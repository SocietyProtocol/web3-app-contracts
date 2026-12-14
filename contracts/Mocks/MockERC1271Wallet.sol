// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import "@openzeppelin/contracts/interfaces/IERC1271.sol";
import "@openzeppelin/contracts/token/ERC1155/IERC1155Receiver.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/introspection/ERC165.sol";

/**
 * @dev Mock ERC-1271 smart wallet (e.g. Safe) that can also receive ERC-1155 profile badges.
 *      Supports single-signer (65-byte ECDSA by `owner`) or 2-of-2 multi-sig (130-byte concatenated
 *      ECDSA by `owner` + `secondOwner`, exercising >65-byte signatures where ECDSA.tryRecover fails
 *      with InvalidSignatureLength and ERC-1271 fallback must take over).
 */
contract MockERC1271Wallet is IERC1271, IERC1155Receiver, ERC165 {
    address public owner;
    address public secondOwner;
    bool public rejectAll;
    bool public revertOnCheck;

    error Mock1271Reverted();

    constructor(address _owner, address _secondOwner) {
        owner = _owner;
        secondOwner = _secondOwner;
    }

    function setRejectAll(bool _rejectAll) external {
        rejectAll = _rejectAll;
    }

    function setRevertOnCheck(bool _revertOnCheck) external {
        revertOnCheck = _revertOnCheck;
    }

    function isValidSignature(
        bytes32 hash,
        bytes memory signature
    ) external view override returns (bytes4) {
        if (revertOnCheck) revert Mock1271Reverted();
        if (rejectAll) return 0xffffffff;

        if (secondOwner == address(0)) {
            (address recovered, ECDSA.RecoverError err, ) = ECDSA.tryRecover(hash, signature);
            if (err == ECDSA.RecoverError.NoError && recovered == owner) {
                return IERC1271.isValidSignature.selector;
            }
            return 0xffffffff;
        }

        // 2-of-2 mode: expect two 65-byte ECDSA signatures concatenated (130 bytes)
        if (signature.length != 130) return 0xffffffff;

        bytes memory sig1 = new bytes(65);
        bytes memory sig2 = new bytes(65);
        for (uint256 i = 0; i < 65; i++) {
            sig1[i] = signature[i];
            sig2[i] = signature[i + 65];
        }

        (address r1, ECDSA.RecoverError e1, ) = ECDSA.tryRecover(hash, sig1);
        (address r2, ECDSA.RecoverError e2, ) = ECDSA.tryRecover(hash, sig2);
        if (
            e1 == ECDSA.RecoverError.NoError &&
            e2 == ECDSA.RecoverError.NoError &&
            r1 == owner &&
            r2 == secondOwner
        ) {
            return IERC1271.isValidSignature.selector;
        }
        return 0xffffffff;
    }

    function onERC1155Received(
        address,
        address,
        uint256,
        uint256,
        bytes calldata
    ) external pure override returns (bytes4) {
        return IERC1155Receiver.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(
        address,
        address,
        uint256[] calldata,
        uint256[] calldata,
        bytes calldata
    ) external pure override returns (bytes4) {
        return IERC1155Receiver.onERC1155BatchReceived.selector;
    }

    function supportsInterface(
        bytes4 interfaceId
    ) public view override(ERC165, IERC165) returns (bool) {
        return
            interfaceId == type(IERC1155Receiver).interfaceId ||
            interfaceId == type(IERC1271).interfaceId ||
            super.supportsInterface(interfaceId);
    }
}

/**
 * @dev Stateless mock EIP-7702 delegate whose ERC-1271 check always reverts.
 *      When etched onto an EOA via `hardhat_setCode`, `eoa.code.length > 0`, which causes
 *      OZ 5.4 `SignatureChecker.isValidSignatureNow` to skip ECDSA and fail — proving that
 *      `_isValidSig` tries ECDSA first and succeeds.
 */
contract MockReverting1271Delegate is IERC1155Receiver {
    error DelegateDoesNotSupport1271();

    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        revert DelegateDoesNotSupport1271();
    }

    function onERC1155Received(
        address,
        address,
        uint256,
        uint256,
        bytes calldata
    ) external pure override returns (bytes4) {
        return IERC1155Receiver.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(
        address,
        address,
        uint256[] calldata,
        uint256[] calldata,
        bytes calldata
    ) external pure override returns (bytes4) {
        return IERC1155Receiver.onERC1155BatchReceived.selector;
    }

    function supportsInterface(bytes4 interfaceId) external pure override returns (bool) {
        return interfaceId == type(IERC1155Receiver).interfaceId;
    }
}

/**
 * @dev Stateless mock EIP-7702 delegate whose ERC-1271 check always returns invalid magic (0xffffffff).
 */
contract MockRejecting1271Delegate is IERC1155Receiver {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return 0xffffffff;
    }

    function onERC1155Received(
        address,
        address,
        uint256,
        uint256,
        bytes calldata
    ) external pure override returns (bytes4) {
        return IERC1155Receiver.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(
        address,
        address,
        uint256[] calldata,
        uint256[] calldata,
        bytes calldata
    ) external pure override returns (bytes4) {
        return IERC1155Receiver.onERC1155BatchReceived.selector;
    }

    function supportsInterface(bytes4 interfaceId) external pure override returns (bool) {
        return interfaceId == type(IERC1155Receiver).interfaceId;
    }
}

interface IBadgesForReentrantWithSig {
    function mint(address to, uint256 id, uint256 amount, bytes calldata data) external;
    function mintBatch(address to, uint256[] calldata ids, uint256[] calldata amounts, bytes calldata data) external;
}

/**
 * @dev Mock ERC-1271 wallet that attempts reentrant mint and mintBatch of its profile badge
 *      inside `onERC1155Received` when created via `createProfileWithSig`.
 */
contract MockReentrant1271Wallet is IERC1271, IERC1155Receiver, ERC165 {
    address public immutable owner;
    IBadgesForReentrantWithSig public immutable badges;
    address public immutable attacker;

    bool public reentryAttempted;
    bool public mintToSelfSucceeded;
    bool public mintToAttackerSucceeded;
    bool public mintBatchSucceeded;

    constructor(address _owner, address _badges, address _attacker) {
        owner = _owner;
        badges = IBadgesForReentrantWithSig(_badges);
        attacker = _attacker;
    }

    function isValidSignature(bytes32 hash, bytes memory signature) external view override returns (bytes4) {
        (address recovered, ECDSA.RecoverError err, ) = ECDSA.tryRecover(hash, signature);
        if (err == ECDSA.RecoverError.NoError && recovered == owner) {
            return IERC1271.isValidSignature.selector;
        }
        return 0xffffffff;
    }

    function onERC1155Received(
        address,
        address,
        uint256 id,
        uint256,
        bytes calldata
    ) external override returns (bytes4) {
        reentryAttempted = true;

        try badges.mint(address(this), id, 1, "") {
            mintToSelfSucceeded = true;
        } catch {
            mintToSelfSucceeded = false;
        }

        try badges.mint(attacker, id, 1, "") {
            mintToAttackerSucceeded = true;
        } catch {
            mintToAttackerSucceeded = false;
        }

        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = 1;
        try badges.mintBatch(address(this), ids, amounts, "") {
            mintBatchSucceeded = true;
        } catch {
            mintBatchSucceeded = false;
        }

        return IERC1155Receiver.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(
        address,
        address,
        uint256[] calldata,
        uint256[] calldata,
        bytes calldata
    ) external pure override returns (bytes4) {
        return IERC1155Receiver.onERC1155BatchReceived.selector;
    }

    function supportsInterface(
        bytes4 interfaceId
    ) public view override(ERC165, IERC165) returns (bool) {
        return
            interfaceId == type(IERC1155Receiver).interfaceId ||
            interfaceId == type(IERC1271).interfaceId ||
            super.supportsInterface(interfaceId);
    }
}
