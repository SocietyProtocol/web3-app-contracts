// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import "@openzeppelin/contracts-upgradeable/token/ERC1155/ERC1155Upgradeable.sol";
import "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/token/ERC1155/extensions/ERC1155SupplyUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/cryptography/EIP712Upgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/NoncesUpgradeable.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import "./ISocietyBadgeHook.sol";

/// @title Society Protocol Badges
/// @notice Manages badges and user profiles for the Society Protocol
/// @dev Implements ERC1155 with AccessControl, UUPS Upgradeability, and custom hooks
contract SocietyProtocolBadges is
    Initializable,
    ERC1155Upgradeable,
    AccessControlUpgradeable,
    ERC1155SupplyUpgradeable,
    UUPSUpgradeable,
    EIP712Upgradeable,
    NoncesUpgradeable
{
    /// @notice Role required to create or modify "official" protocol badges.
    bytes32 public constant OFFICIAL_BADGE_CREATOR_ROLE =
        keccak256("OFFICIAL_BADGE_CREATOR_ROLE");
    /// @notice Role required to authorize contract upgrades.
    bytes32 public constant CONTRACT_UPGRADER_ROLE =
        keccak256("CONTRACT_UPGRADER_ROLE");
    /// @notice Role granted to CommunityRegistry, allowing it to create community badges and perform privileged mints.
    bytes32 public constant COMMUNITY_MANAGER_ROLE =
        keccak256("COMMUNITY_MANAGER_ROLE");

    /// @notice Permission type: Only the recipient can perform the action (e.g., self-minting).
    uint256 public constant PERM_SELF = 1;
    /// @notice Permission type: Anyone can perform the action.
    uint256 public constant PERM_EVERYONE = 2;
    /// @notice IDs up to and including this value are reserved. The first badge ID is STARTING_BADGE_ID + 1.
    uint256 public constant STARTING_BADGE_ID = 10;
    /// @notice Maximum number of rules allowed per permission array (canMint/canTransfer/canBurn).
    uint256 public constant MAX_PERMISSION_RULES = 10;

    /// @dev EIP-712 typehash for invitations.
    bytes32 private constant INVITE_TYPEHASH =
        keccak256("Invite(address inviter,address invitee,uint256 nonce,uint256 expiry)");
    /// @dev EIP-712 typehash for relayed profile creation.
    bytes32 private constant CREATE_PROFILE_TYPEHASH =
        keccak256("CreateProfile(address user,string metadataURI,uint256 nonce,uint256 deadline)");
    /// @dev EIP-712 typehash for relayed profile URI updates.
    bytes32 private constant UPDATE_PROFILE_URI_TYPEHASH =
        keccak256("UpdateProfileURI(address user,uint256 id,string newUri,uint256 nonce,uint256 deadline)");
    /// @dev EIP-712 typehash for relayed invitation acceptance.
    bytes32 private constant ACCEPT_INVITE_TYPEHASH =
        keccak256("AcceptInvite(address invitee,address inviter,uint256 inviteNonce,uint256 inviteExpiry,uint256 nonce,uint256 deadline)");

    /// @notice Returns true if inviter has already had their invite accepted by invitee.
    mapping(address => mapping(address => bool)) public hasInvited;
    /// @notice Returns true if a nonce has been consumed for a given inviter.
    mapping(address => mapping(uint256 => bool)) public usedNonces;
    /// @notice Ordered list of invitees per inviter.
    mapping(address => address[]) private _invitees;

    /**
     * @dev Core information for a badge type.
     * @param name Human-readable name of the badge.
     * @param hook Optional address of a contract implementing ISocietyBadgeHook for dynamic logic.
     * @param isOfficial True if the badge is an official protocol-level badge.
     * @param isCommunityBadge True if the badge has community-specific properties.
     * @param metadataURI The IPFS or HTTPS link to the badge's metadata.
     */
    struct BadgeInfo {
        string name;
        address hook;
        bool isOfficial;
        bool isCommunityBadge;
        string metadataURI;
    }

    /// @notice Maps a badge ID to its detailed configuration.
    mapping(uint256 => BadgeInfo) public badges;

    /**
     * @notice Permissions for minting a badge.
     * @dev badgeId => uint256[] (array of required badge IDs or permission constants like PERM_EVERYONE).
     */
    mapping(uint256 => uint256[]) public canMint;
    /**
     * @notice Permissions for transferring a badge.
     * @dev badgeId => uint256[] (array of required badge IDs or permission constants like PERM_EVERYONE).
     */
    mapping(uint256 => uint256[]) public canTransfer;
    /**
     * @notice Permissions for burning a badge.
     * @dev badgeId => uint256[] (array of required badge IDs or permission constants like PERM_EVERYONE).
     */
    mapping(uint256 => uint256[]) public canBurn;

    /**
     * @notice Maps a badge ID and an address to whether that address has permission to edit the badge's settings.
     * @dev badgeId => editor => isAllowed.
     */
    mapping(uint256 => mapping(address => bool)) public canEdit;

    /**
     * @notice Maps a user's address to their unique profile badge ID.
     * @dev user => profileBadgeId. Each user can have only one profile badge.
     */
    mapping(address => uint256) public profileBadgeId;

    /// @notice True if the badge ID was created as a user profile badge.
    mapping(uint256 => bool) public isProfileBadge;

    /// @dev Per-badge mint mutex set during the ERC1155 callback window to block reentrant extra mints.
    mapping(uint256 => bool) private _profileMintLocked;

    /// @notice The most recently assigned badge ID. The next badge will receive nextTokenId + 1.
    uint256 public nextTokenId;

    /// @dev Returns true if the badge ID has been created.
    function _badgeExists(uint256 id) internal view returns (bool) {
        return id > STARTING_BADGE_ID && id <= nextTokenId;
    }

    /**
     * @notice Emitted when a new badge type is created.
     * @param id The unique ID assigned to the new badge.
     * @param name human-readable name of the badge.
     * @param isOfficial True if created as an official badge.
     * @param isCommunityBadge True if created as a community badge.
     * @param creator The address that initiated the creation.
     */
    event BadgeCreated(
        uint256 indexed id,
        string name,
        bool isOfficial,
        bool isCommunityBadge,
        address indexed creator
    );
    /**
     * @notice Emitted when an existing badge's metadata or status is updated.
     */
    event BadgeModified(
        uint256 indexed id,
        string name,
        bool isOfficial,
        bool isCommunityBadge,
        string metadataURI
    );
    /**
     * @notice Emitted when an editor's permissions for a badge are updated.
     */
    event EditorsUpdated(
        uint256 indexed id,
        address indexed editor,
        bool isAllowed
    );
    /**
     * @notice Emitted to summarize the initial permissions assigned to a badge.
     */
    event BadgePermissions(
        uint256 indexed id,
        uint256[] minters,
        uint256[] transferers,
        uint256[] burners,
        address[] editors
    );
    /// @notice Emitted when the hook contract for a badge is changed.
    event HookUpdated(uint256 indexed id, address indexed hook);
    /// @notice Emitted when a user creates their unique profile badge.
    event ProfileCreated(address indexed user, uint256 indexed id);
    /// @notice Emitted when a user successfully accepts an invitation.
    event UserInvited(address indexed inviter, address indexed invitee, uint256 nonce);

    // --- Custom Errors ---
    /// @notice Generic unauthorized access error.
    error Unauthorized();
    /// @notice Attempted to interact with a badge that has not been created yet.
    error BadgeDoesNotExist();
    /// @notice Attempted to update a profile URI without ownership or if the badge isn't a profile.
    error NotProfileOwner();
    /// @notice User attempted to create a second profile badge.
    error ProfileAlreadyExists();
    /// @notice Attempted to mint more than one instance of a profile badge.
    error ProfileMustBeUnique();
    /// @notice The badge's hook contract denied the minting operation.
    error MintDeniedByHook();
    /// @notice The badge's hook contract denied the transfer operation.
    error TransferDeniedByHook();
    /// @notice The badge's hook contract denied the burning operation.
    error BurnDeniedByHook();
    /// @notice Standard credential-based minting permission check failed.
    error MintNotAuthorized();
    /// @notice Standard credential-based transfer permission check failed.
    error TransferNotAuthorized();
    /// @notice Standard credential-based burning permission check failed.
    error BurnNotAuthorized();
    /// @notice User has already been invited or accepted an invite.
    error AlreadyInvited();
    /// @notice Invitation signature verification failed.
    error InvalidSignature();
    /// @notice A user attempted to invite themselves.
    error SelfInvitation();
    /// @notice A circular invitation was detected (invitee has already invited the inviter).
    error CircularInvitation();
    /// @notice The invite signature has passed its expiry timestamp.
    error SignatureExpired();
    /// @notice This nonce has already been used by the inviter.
    error NonceAlreadyUsed();
    /// @notice A permission rule references an ID that is not a valid constant or existing badge.
    error InvalidPermissionRule(uint256 rule);
    /// @notice A permission array exceeds the maximum allowed length.
    error TooManyPermissionRules();
    /// @notice The hook address provided is already set on this badge.
    error HookAlreadySet();
    /// @notice A zero address was provided where a valid address is required.
    error InvalidAddress();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /**
     * @notice Initializes the Badge contract, setting up base roles and initializing required extensions.
     */
    function initialize() public initializer {
        __ERC1155_init("");
        __AccessControl_init();
        __ERC1155Supply_init();
        __UUPSUpgradeable_init();
        __EIP712_init("SocietyProtocol", "1");
        __Nonces_init();

        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender);
        _grantRole(CONTRACT_UPGRADER_ROLE, msg.sender);
        _grantRole(OFFICIAL_BADGE_CREATOR_ROLE, msg.sender);

        nextTokenId = STARTING_BADGE_ID;
    }

    /**
     * @notice Creates a new badge type with specific metadata and permissions.
     * @param name Human-readable name.
     * @param isOfficial If true, requires the caller to have `OFFICIAL_BADGE_CREATOR_ROLE`.
     * @param isCommunityBadge Flag for community categorization.
     * @param hook Address of the custom logic contract (optional).
     * @param metadataURI IPFS/HTTPS link to metadata.
     * @param minters Array of IDs/constants allowed to mint.
     * @param transferers Array of IDs/constants allowed to transfer.
     * @param burners Array of IDs/constants allowed to burn.
     * @param editors Array of addresses allowed to modify this badge later.
     * @return id The newly assigned badge ID.
     */
    function createBadge(
        string memory name,
        bool isOfficial,
        bool isCommunityBadge,
        address hook,
        string memory metadataURI,
        uint256[] memory minters,
        uint256[] memory transferers,
        uint256[] memory burners,
        address[] memory editors
    ) external returns (uint256) {
        if (isOfficial) {
            // Check for OFFICIAL_BADGE_CREATOR_ROLE
            if (!hasRole(OFFICIAL_BADGE_CREATOR_ROLE, msg.sender)) {
                revert AccessControlUnauthorizedAccount(
                    msg.sender,
                    OFFICIAL_BADGE_CREATOR_ROLE
                );
            }
        }
        if (isCommunityBadge) {
            if (!hasRole(COMMUNITY_MANAGER_ROLE, msg.sender)) {
                revert AccessControlUnauthorizedAccount(
                    msg.sender,
                    COMMUNITY_MANAGER_ROLE
                );
            }
        }
        return
            _createBadge(
                name,
                isOfficial,
                isCommunityBadge,
                hook,
                metadataURI,
                minters,
                transferers,
                burners,
                editors,
                msg.sender
            );
    }

    /**
     * @notice Creates a user's unique (soulbound-by-default) profile badge.
     * @param metadataURI Metadata link for the user's profile.
     * @return pid The newly created profile badge ID.
     */
    function createProfile(
        string memory metadataURI
    ) external returns (uint256) {
        return _createProfile(msg.sender, metadataURI);
    }

    /**
     * @notice Creates a user's unique profile badge via an EIP-712 signature submitted by a relayer.
     * @param user The address that will own the profile badge and signed the authorization.
     * @param metadataURI Metadata link for the user's profile.
     * @param deadline Unix timestamp after which the signature is no longer valid.
     * @param sig EIP-712 signature from `user` (EOA ECDSA or ERC-1271 contract signature).
     * @return pid The newly created profile badge ID.
     */
    function createProfileWithSig(
        address user,
        string calldata metadataURI,
        uint256 deadline,
        bytes calldata sig
    ) external returns (uint256) {
        if (user == address(0)) revert InvalidAddress();
        if (block.timestamp > deadline) revert SignatureExpired();

        uint256 nonce = _useNonce(user);
        bytes32 digest = _hashTypedDataV4(
            keccak256(
                abi.encode(
                    CREATE_PROFILE_TYPEHASH,
                    user,
                    keccak256(bytes(metadataURI)),
                    nonce,
                    deadline
                )
            )
        );
        if (!_isValidSig(user, digest, sig)) revert InvalidSignature();

        return _createProfile(user, metadataURI);
    }

    function _createProfile(
        address user,
        string memory metadataURI
    ) internal returns (uint256) {
        if (profileBadgeId[user] != 0) revert ProfileAlreadyExists();

        uint256[] memory empty = new uint256[](0);
        address[] memory noEditors = new address[](0);

        // Create the badge type — no editors: updateProfileURI has its own ownership check
        uint256 pid = _createBadge(
            "Profile",
            false,
            false,
            address(0),
            metadataURI,
            empty,
            empty,
            empty,
            noEditors,
            user
        );

        // Mark as profile badge and assign owner before minting (CEI) so _update authorizes
        // the single initial mint to `user` without mutating canMint storage.
        isProfileBadge[pid] = true;
        profileBadgeId[user] = pid;
        _mint(user, pid, 1, "");
        emit ProfileCreated(user, pid);
        return pid;
    }

    /**
     * @dev Internal helper for badge creation logic.
     */
    function _validateRules(uint256[] memory rules, bool allowEveryone) internal view {
        if (rules.length > MAX_PERMISSION_RULES) revert TooManyPermissionRules();
        for (uint256 i = 0; i < rules.length; i++) {
            uint256 rule = rules[i];
            if (rule == PERM_EVERYONE) {
                if (!allowEveryone) revert InvalidPermissionRule(rule);
            } else if (rule != PERM_SELF) {
                if (rule < STARTING_BADGE_ID || !_badgeExists(rule)) {
                    revert InvalidPermissionRule(rule);
                }
            }
        }
    }

    function _createBadge(
        string memory name,
        bool isOfficial,
        bool isCommunityBadge,
        address hook,
        string memory metadataURI,
        uint256[] memory minters,
        uint256[] memory transferers,
        uint256[] memory burners,
        address[] memory editors,
        address creator
    ) internal returns (uint256) {
        _validateRules(minters, true);
        _validateRules(transferers, false);
        _validateRules(burners, false);

        nextTokenId++;
        uint256 id = nextTokenId;

        badges[id] = BadgeInfo({
            name: name,
            hook: hook,
            isOfficial: isOfficial,
            isCommunityBadge: isCommunityBadge,
            metadataURI: metadataURI
        });

        if (hook != address(0)) {
            emit HookUpdated(id, hook);
        }

        canMint[id] = minters;
        canTransfer[id] = transferers;
        canBurn[id] = burners;

        // Setup editors
        for (uint256 i = 0; i < editors.length; i++) {
            canEdit[id][editors[i]] = true;
            emit EditorsUpdated(id, editors[i], true);
        }

        emit BadgeCreated(id, name, isOfficial, isCommunityBadge, creator);
        emit BadgePermissions(id, minters, transferers, burners, editors);
        return id;
    }

    /**
     * @notice Updates the hook contract for a specific badge ID.
     * @param id The badge type ID.
     * @param hook The new hook contract address.
     */
    function setBadgeHook(uint256 id, address hook) external {
        if (!canEdit[id][msg.sender]) revert Unauthorized();
        if (badges[id].hook == hook) revert HookAlreadySet();
        badges[id].hook = hook;
        emit HookUpdated(id, hook);
    }

    /**
     * @notice Modifies a badge's name, official status, and URI.
     * @dev Toggling official status requires `OFFICIAL_BADGE_CREATOR_ROLE`.
     *      The `isCommunityBadge` flag is immutable after badge creation.
     */
    function modifyBadge(
        uint256 id,
        string memory name,
        bool isOfficial,
        string memory metadataURI
    ) external {
        if (!_badgeExists(id)) revert BadgeDoesNotExist();

        // Check edit permission
        if (!canEdit[id][msg.sender]) revert Unauthorized();

        BadgeInfo storage badge = badges[id];

        // Check for official badge status toggling
        // Only OFFICIAL_BADGE_CREATOR_ROLE can change isOfficial status (promotion or demotion)
        if (isOfficial != badge.isOfficial) {
            if (!hasRole(OFFICIAL_BADGE_CREATOR_ROLE, msg.sender)) {
                revert AccessControlUnauthorizedAccount(
                    msg.sender,
                    OFFICIAL_BADGE_CREATOR_ROLE
                );
            }
        }

        badge.name = name;
        badge.isOfficial = isOfficial;
        badge.metadataURI = metadataURI;

        emit BadgeModified(id, name, isOfficial, badge.isCommunityBadge, metadataURI);
        emit URI(metadataURI, id);
    }

    /**
     * @notice Standard ERC1155 minting wrapper.
     */
    function mint(
        address to,
        uint256 id,
        uint256 amount,
        bytes memory data
    ) public {
        if (!_badgeExists(id)) revert BadgeDoesNotExist();
        // Permission check is done in _update
        _mint(to, id, amount, data);
    }

    /**
     * @notice Batch mint multiple badges to a single recipient.
     */
    function mintBatch(
        address to,
        uint256[] memory ids,
        uint256[] memory amounts,
        bytes memory data
    ) public {
        for (uint256 i = 0; i < ids.length; i++) {
            if (!_badgeExists(ids[i])) revert BadgeDoesNotExist();
        }
        // Permission check is done in _update
        _mintBatch(to, ids, amounts, data);
    }

    /**
     * @notice Transfers a badge from one address to another.
     * @dev SECURITY NOTE: Bypasses standard `isApprovedForAll` check to enable permission-based automated logic in `_update`.
     */
    function safeTransferFrom(
        address from,
        address to,
        uint256 id,
        uint256 value,
        bytes memory data
    ) public override {
        // We skip the standard approval check since we want our badge-based
        // permissions in _update to be the sole authority.
        _safeTransferFrom(from, to, id, value, data);
    }

    /**
     * @notice Batch transfers badges from one address to another.
     * @dev SECURITY NOTE: Bypasses standard `isApprovedForAll` check.
     */
    function safeBatchTransferFrom(
        address from,
        address to,
        uint256[] memory ids,
        uint256[] memory values,
        bytes memory data
    ) public override {
        // We skip the standard approval check since we want our badge-based
        // permissions in _update to be the sole authority.
        _safeBatchTransferFrom(from, to, ids, values, data);
    }

    /**
     * @notice Standard public burn function.
     */
    function burn(address from, uint256 id, uint256 value) public {
        if (!_badgeExists(id)) revert BadgeDoesNotExist();
        _burn(from, id, value);
    }

    /**
     * @notice Batch burn multiple badges.
     */
    function burnBatch(
        address from,
        uint256[] memory ids,
        uint256[] memory values
    ) public {
        for (uint256 i = 0; i < ids.length; i++) {
            if (!_badgeExists(ids[i])) revert BadgeDoesNotExist();
        }
        _burnBatch(from, ids, values);
    }

    /**
     * @notice Mints a single badge type to multiple different addresses in one call.
     */
    function mintToMultiple(
        address[] memory to,
        uint256 id,
        uint256 amount,
        bytes memory data
    ) public {
        if (!_badgeExists(id)) revert BadgeDoesNotExist();
        for (uint256 i = 0; i < to.length; i++) {
            // Permission check is done in _update for each mint
            _mint(to[i], id, amount, data);
        }
    }

    /**
     * @notice Updates the metadata URI for a badge.
     * @dev Reserved for badge editors.
     */
    function setURI(uint256 id, string memory newUri) external {
        if (!canEdit[id][msg.sender]) revert Unauthorized();
        badges[id].metadataURI = newUri;
        emit URI(newUri, id);
    }

    /**
     * @notice Specifically for profile badges, allows the user holding it to update their metadata link.
     */
    function updateProfileURI(uint256 id, string memory newUri) external {
        _updateProfileURI(msg.sender, id, newUri);
    }

    /**
     * @notice Updates a user's profile badge metadata URI via an EIP-712 signature submitted by a relayer.
     * @param user The profile owner who signed the update authorization.
     * @param id The user's profile badge ID.
     * @param newUri New metadata URI.
     * @param deadline Unix timestamp after which the signature is no longer valid.
     * @param sig EIP-712 signature from `user` (EOA ECDSA or ERC-1271 contract signature).
     */
    function updateProfileURIWithSig(
        address user,
        uint256 id,
        string calldata newUri,
        uint256 deadline,
        bytes calldata sig
    ) external {
        if (user == address(0)) revert InvalidAddress();
        if (block.timestamp > deadline) revert SignatureExpired();

        uint256 nonce = _useNonce(user);
        bytes32 digest = _hashTypedDataV4(
            keccak256(
                abi.encode(
                    UPDATE_PROFILE_URI_TYPEHASH,
                    user,
                    id,
                    keccak256(bytes(newUri)),
                    nonce,
                    deadline
                )
            )
        );
        if (!_isValidSig(user, digest, sig)) revert InvalidSignature();

        _updateProfileURI(user, id, newUri);
    }

    function _updateProfileURI(
        address user,
        uint256 id,
        string memory newUri
    ) internal {
        if (id == 0 || profileBadgeId[user] != id) revert NotProfileOwner();

        badges[id].metadataURI = newUri;
        emit URI(newUri, id);
    }

    /**
     * @notice Standard ERC1155 URI getter.
     */
    function uri(uint256 id) public view override returns (string memory) {
        return badges[id].metadataURI;
    }

    /**
     * @notice Returns the account balance for a specific badge.
     * @dev Redirects check to the badge's hook if one is configured.
     */
    function balanceOf(
        address account,
        uint256 id
    ) public view override returns (uint256) {
        address hook = badges[id].hook;
        if (hook != address(0)) {
            return ISocietyBadgeHook(hook).onBalanceOf(account, id);
        }
        return super.balanceOf(account, id);
    }

    /**
     * @notice Batch getter for badge balances.
     */
    function balanceOfBatch(
        address[] memory accounts,
        uint256[] memory ids
    ) public view override returns (uint256[] memory) {
        uint256[] memory batchBalances = new uint256[](accounts.length);
        for (uint256 i = 0; i < accounts.length; ++i) {
            batchBalances[i] = balanceOf(accounts[i], ids[i]);
        }
        return batchBalances;
    }

    /**
     * @notice Returns the credentials (badge IDs) required to mint this badge type.
     */
    function getBadgeMinters(
        uint256 id
    ) external view returns (uint256[] memory) {
        return canMint[id];
    }

    /**
     * @notice Returns the credentials (badge IDs) required to transfer this badge type.
     */
    function getBadgeTransferers(
        uint256 id
    ) external view returns (uint256[] memory) {
        return canTransfer[id];
    }

    /**
     * @notice Accepts an invitation signed by an inviter.
     * @dev Caller must be the invitee encoded in the signature — use `acceptInviteWithSig` for relayed acceptance.
     * @param inviter  Address that created and signed the invite.
     * @param nonce    Unique value chosen by the inviter; allows multiple pending invites.
     * @param expiry   Unix timestamp after which the signature is no longer valid.
     * @param signature EIP-712 signature from the inviter.
     */
    function acceptInvite(
        address inviter,
        uint256 nonce,
        uint256 expiry,
        bytes calldata signature
    ) external {
        _acceptInvite(msg.sender, inviter, nonce, expiry, signature);
    }

    /**
     * @notice Accepts an invitation on behalf of an invitee using EIP-712 signatures from both inviter and invitee.
     * @param invitee      Address accepting the invitation.
     * @param inviter      Address that created and signed the invite.
     * @param inviteNonce  Unique value chosen by the inviter.
     * @param inviteExpiry Unix timestamp after which the inviter's signature expires.
     * @param inviterSig   EIP-712 `Invite` signature from `inviter`.
     * @param deadline     Unix timestamp after which the invitee's `AcceptInvite` signature expires.
     * @param inviteeSig   EIP-712 `AcceptInvite` signature from `invitee`.
     */
    function acceptInviteWithSig(
        address invitee,
        address inviter,
        uint256 inviteNonce,
        uint256 inviteExpiry,
        bytes calldata inviterSig,
        uint256 deadline,
        bytes calldata inviteeSig
    ) external {
        if (invitee == address(0) || inviter == address(0)) revert InvalidAddress();
        if (block.timestamp > deadline) revert SignatureExpired();

        uint256 nonce = _useNonce(invitee);
        bytes32 digest = _hashTypedDataV4(
            keccak256(
                abi.encode(
                    ACCEPT_INVITE_TYPEHASH,
                    invitee,
                    inviter,
                    inviteNonce,
                    inviteExpiry,
                    nonce,
                    deadline
                )
            )
        );
        if (!_isValidSig(invitee, digest, inviteeSig)) revert InvalidSignature();

        _acceptInvite(invitee, inviter, inviteNonce, inviteExpiry, inviterSig);
    }

    function _acceptInvite(
        address invitee,
        address inviter,
        uint256 inviteNonce,
        uint256 expiry,
        bytes memory inviterSig
    ) internal {
        if (inviter == invitee) revert SelfInvitation();
        if (hasInvited[invitee][inviter]) revert CircularInvitation();
        if (block.timestamp > expiry) revert SignatureExpired();
        if (usedNonces[inviter][inviteNonce]) revert NonceAlreadyUsed();
        if (hasInvited[inviter][invitee]) revert AlreadyInvited();

        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(
            INVITE_TYPEHASH,
            inviter,
            invitee,
            inviteNonce,
            expiry
        )));

        if (!_isValidSig(inviter, digest, inviterSig)) revert InvalidSignature();

        usedNonces[inviter][inviteNonce] = true;
        hasInvited[inviter][invitee] = true;
        _invitees[inviter].push(invitee);

        emit UserInvited(inviter, invitee, inviteNonce);
    }

    /**
     * @dev Validates a signature by attempting ECDSA recovery first and falling back to ERC-1271.
     *      Unlike OZ 5.4 `SignatureChecker.isValidSignatureNow` (which skips ECDSA whenever
     *      `signer.code.length > 0`), trying ECDSA first preserves support for EIP-7702-delegated EOAs
     *      whose delegate contract may not implement ERC-1271, while still supporting deployed
     *      ERC-1271 smart wallets (e.g., Safe).
     */
    function _isValidSig(
        address signer,
        bytes32 digest,
        bytes memory sig
    ) internal view returns (bool) {
        if (signer == address(0)) return false;
        (address recovered, ECDSA.RecoverError err, ) = ECDSA.tryRecover(digest, sig);
        if (err == ECDSA.RecoverError.NoError && recovered == signer) {
            return true;
        }
        if (signer.code.length == 0) return false;
        return SignatureChecker.isValidERC1271SignatureNow(signer, digest, sig);
    }

    /**
     * @notice Returns all addresses that have accepted an invite from the given inviter.
     */
    function getInvitees(address inviter) external view returns (address[] memory) {
        return _invitees[inviter];
    }

    /**
     * @notice Returns the credentials (badge IDs) required to burn this badge type.
     */
    function getBadgeBurners(
        uint256 id
    ) external view returns (uint256[] memory) {
        return canBurn[id];
    }

    /// @notice Returns true if the badge was created as a community-owned badge via the registry.
    function getIsCommunityBadge(uint256 id) external view returns (bool) {
        return badges[id].isCommunityBadge;
    }

    /// @notice Returns true if a badge with the given ID has been created.
    function badgeExists(uint256 id) external view returns (bool) {
        return _badgeExists(id);
    }

    /**
     * @notice Overridden internal update hook to enforce all badge permissions.
     * @dev This is the central security mechanism. It checks:
     * 1. Hook contracts (highest priority).
     * 2. Permission constants (PERM_EVERYONE, PERM_SELF).
     * 3. Badge-gated requirements (user MUST hold a specific badge ID).
     */
    function _update(
        address from,
        address to,
        uint256[] memory ids,
        uint256[] memory values
    ) internal override(ERC1155Upgradeable, ERC1155SupplyUpgradeable) {
        for (uint256 i = 0; i < ids.length; i++) {
            uint256 id = ids[i];

            // Profile badges are strictly one-of-one.
            // _profileMintLocked blocks reentrant extra mints during the ERC1155 callback window
            // (when totalSupply is still 0 but the first mint is in progress).
            // totalSupply >= 1 blocks any subsequent non-reentrant minting attempts.
            if (isProfileBadge[id] && from == address(0)) {
                if (values[i] != 1 || totalSupply(id) >= 1 || _profileMintLocked[id]) revert ProfileMustBeUnique();
                _profileMintLocked[id] = true;
            }

            address hook = badges[id].hook;

            if (hook != address(0)) {
                // Hook has priority
                if (from == address(0)) {
                    if (
                        !ISocietyBadgeHook(hook).onCheckMint(
                            msg.sender,
                            to,
                            id,
                            values[i]
                        )
                    ) revert MintDeniedByHook();
                } else if (to == address(0)) {
                    if (
                        !ISocietyBadgeHook(hook).onCheckBurn(
                            msg.sender,
                            from,
                            id,
                            values[i]
                        )
                    ) revert BurnDeniedByHook();
                } else {
                    if (
                        !ISocietyBadgeHook(hook).onCheckTransfer(
                            msg.sender,
                            from,
                            to,
                            id,
                            values[i]
                        )
                    ) revert TransferDeniedByHook();
                }
            } else {
                // Fallback to badge-based permission logic
                uint256[] storage rules;
                if (from == address(0)) {
                    rules = canMint[id];
                } else if (to == address(0)) {
                    rules = canBurn[id];
                } else {
                    rules = canTransfer[id];
                }

                // CommunityRegistry can mint isCommunityBadge badges without permission checks.
                // Profile badges can be minted once to their assigned owner (including via relayer).
                bool allowed = (from == address(0)
                    && hasRole(COMMUNITY_MANAGER_ROLE, msg.sender)
                    && badges[id].isCommunityBadge)
                    || (from == address(0)
                        && isProfileBadge[id]
                        && profileBadgeId[to] == id);
                if (!allowed) {
                    for (uint256 j = 0; j < rules.length; j++) {
                        uint256 rule = rules[j];

                        if (rule == PERM_EVERYONE) {
                            allowed = true;
                            break;
                        }
                        if (rule == PERM_SELF) {
                            if (from == address(0)) {
                                if (to == msg.sender) {
                                    allowed = true;
                                    break;
                                }
                            } else {
                                if (from == msg.sender) {
                                    allowed = true;
                                    break;
                                }
                            }
                        }
                        if (rule >= STARTING_BADGE_ID) {
                            // User must hold the required badge effectively (hook check included)
                            if (super.balanceOf(msg.sender, rule) > 0) {
                                allowed = true;
                                break;
                            }
                        }
                    }
                }

                if (!allowed) {
                    if (from == address(0)) revert MintNotAuthorized();
                    else if (to == address(0)) revert BurnNotAuthorized();
                    else revert TransferNotAuthorized();
                }
            }
        }
        super._update(from, to, ids, values);
    }

    function _authorizeUpgrade(
        address newImplementation
    ) internal override onlyRole(CONTRACT_UPGRADER_ROLE) {}

    /**
     * @notice Standard ERC1155/AccessControl interface support check.
     */
    function supportsInterface(
        bytes4 interfaceId
    )
        public
        view
        override(ERC1155Upgradeable, AccessControlUpgradeable)
        returns (bool)
    {
        return super.supportsInterface(interfaceId);
    }
}
