import { expect } from "chai";
import { ethers, upgrades, network } from "hardhat";
import {
    SocietyProtocolBadges,
    SocietyProtocolBadgesV1,
    MockERC1271Wallet,
} from "../typechain-types";
import { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { buildSafeUpgradeBatch } from "../scripts/generate-safe-upgrade-batch";

describe("SocietyProtocolBadges - *WithSig UUPS Upgrade", function () {
    let badges: SocietyProtocolBadges;
    let owner: SignerWithAddress;
    let relayer: SignerWithAddress;
    let alice: SignerWithAddress;
    let bob: SignerWithAddress;
    let carol: SignerWithAddress;
    let dave: SignerWithAddress;

    const ONE_HOUR = 3600;
    const SEVEN_DAYS = 7 * 24 * 60 * 60;

    beforeEach(async function () {
        [owner, relayer, alice, bob, carol, dave] = await ethers.getSigners();

        const Badges = await ethers.getContractFactory("SocietyProtocolBadges");
        badges = (await upgrades.deployProxy(Badges, [], {
            initializer: "initialize",
            kind: "uups",
        })) as unknown as SocietyProtocolBadges;
        await badges.waitForDeployment();
    });

    // ─── EIP-712 Signing Helpers ──────────────────────────────────────────────

    async function getDomain(verifyingContract?: string, chainIdOverride?: bigint) {
        return {
            name: "SocietyProtocol",
            version: "1",
            chainId: chainIdOverride ?? (await ethers.provider.getNetwork()).chainId,
            verifyingContract: verifyingContract ?? (await badges.getAddress()),
        };
    }

    async function signCreateProfile(
        signer: SignerWithAddress,
        user: string,
        metadataURI: string,
        nonce: bigint,
        deadline: bigint,
        domainOverride?: Awaited<ReturnType<typeof getDomain>>
    ): Promise<string> {
        const domain = domainOverride ?? (await getDomain());
        const types = {
            CreateProfile: [
                { name: "user", type: "address" },
                { name: "metadataURI", type: "string" },
                { name: "nonce", type: "uint256" },
                { name: "deadline", type: "uint256" },
            ],
        };
        return signer.signTypedData(domain, types, {
            user,
            metadataURI,
            nonce,
            deadline,
        });
    }

    async function signUpdateProfileURI(
        signer: SignerWithAddress,
        user: string,
        id: bigint,
        newUri: string,
        nonce: bigint,
        deadline: bigint,
        domainOverride?: Awaited<ReturnType<typeof getDomain>>
    ): Promise<string> {
        const domain = domainOverride ?? (await getDomain());
        const types = {
            UpdateProfileURI: [
                { name: "user", type: "address" },
                { name: "id", type: "uint256" },
                { name: "newUri", type: "string" },
                { name: "nonce", type: "uint256" },
                { name: "deadline", type: "uint256" },
            ],
        };
        return signer.signTypedData(domain, types, {
            user,
            id,
            newUri,
            nonce,
            deadline,
        });
    }

    async function signInvite(
        signer: SignerWithAddress,
        inviter: string,
        invitee: string,
        nonce: bigint,
        expiry: bigint,
        domainOverride?: Awaited<ReturnType<typeof getDomain>>
    ): Promise<string> {
        const domain = domainOverride ?? (await getDomain());
        const types = {
            Invite: [
                { name: "inviter", type: "address" },
                { name: "invitee", type: "address" },
                { name: "nonce", type: "uint256" },
                { name: "expiry", type: "uint256" },
            ],
        };
        return signer.signTypedData(domain, types, {
            inviter,
            invitee,
            nonce,
            expiry,
        });
    }

    async function signAcceptInvite(
        signer: SignerWithAddress,
        invitee: string,
        inviter: string,
        inviteNonce: bigint,
        inviteExpiry: bigint,
        nonce: bigint,
        deadline: bigint,
        domainOverride?: Awaited<ReturnType<typeof getDomain>>
    ): Promise<string> {
        const domain = domainOverride ?? (await getDomain());
        const types = {
            AcceptInvite: [
                { name: "invitee", type: "address" },
                { name: "inviter", type: "address" },
                { name: "inviteNonce", type: "uint256" },
                { name: "inviteExpiry", type: "uint256" },
                { name: "nonce", type: "uint256" },
                { name: "deadline", type: "uint256" },
            ],
        };
        return signer.signTypedData(domain, types, {
            invitee,
            inviter,
            inviteNonce,
            inviteExpiry,
            nonce,
            deadline,
        });
    }

    // ─── Happy Paths ──────────────────────────────────────────────────────────

    describe("Happy paths (relayed EOA signatures)", function () {
        it("createProfileWithSig: creates profile owned by user with BadgeCreated.creator == user", async function () {
            const deadline = BigInt(await time.latest()) + BigInt(ONE_HOUR);
            const nonce = await badges.nonces(alice.address);
            expect(nonce).to.equal(0n);

            const sig = await signCreateProfile(alice, alice.address, "ipfs://alice-v1", nonce, deadline);

            const expectedPid = (await badges.nextTokenId()) + 1n;

            await expect(
                badges.connect(relayer).createProfileWithSig(alice.address, "ipfs://alice-v1", deadline, sig)
            )
                .to.emit(badges, "BadgeCreated")
                .withArgs(expectedPid, "Profile", false, false, alice.address)
                .and.to.emit(badges, "ProfileCreated")
                .withArgs(alice.address, expectedPid);

            expect(await badges.profileBadgeId(alice.address)).to.equal(expectedPid);
            expect(await badges.profileBadgeId(relayer.address)).to.equal(0n);
            expect(await badges.isProfileBadge(expectedPid)).to.be.true;
            expect(await badges.balanceOf(alice.address, expectedPid)).to.equal(1n);
            expect(await badges.balanceOf(relayer.address, expectedPid)).to.equal(0n);
            expect(await (badges as any)["totalSupply(uint256)"](expectedPid)).to.equal(1n);
            expect(await badges.uri(expectedPid)).to.equal("ipfs://alice-v1");
            expect(await badges.getBadgeMinters(expectedPid)).to.deep.equal([]);
            expect(await badges.nonces(alice.address)).to.equal(1n);
        });

        it("updateProfileURIWithSig: updates profile URI via relayer and increments nonce", async function () {
            await badges.connect(alice).createProfile("ipfs://alice-v1");
            const pid = await badges.profileBadgeId(alice.address);

            const deadline = BigInt(await time.latest()) + BigInt(ONE_HOUR);
            const nonce = await badges.nonces(alice.address);
            const sig = await signUpdateProfileURI(alice, alice.address, pid, "ipfs://alice-v2", nonce, deadline);

            await expect(
                badges.connect(relayer).updateProfileURIWithSig(alice.address, pid, "ipfs://alice-v2", deadline, sig)
            )
                .to.emit(badges, "URI")
                .withArgs("ipfs://alice-v2", pid);

            expect(await badges.uri(pid)).to.equal("ipfs://alice-v2");
            expect(await badges.nonces(alice.address)).to.equal(1n);
        });

        it("acceptInviteWithSig: records invite via relayer and increments invitee nonce only", async function () {
            const now = BigInt(await time.latest());
            const inviteNonce = 42n;
            const inviteExpiry = now + BigInt(SEVEN_DAYS);
            const deadline = now + BigInt(ONE_HOUR);

            const inviterSig = await signInvite(alice, alice.address, bob.address, inviteNonce, inviteExpiry);
            const bobNonce = await badges.nonces(bob.address);
            const inviteeSig = await signAcceptInvite(
                bob,
                bob.address,
                alice.address,
                inviteNonce,
                inviteExpiry,
                bobNonce,
                deadline
            );

            await expect(
                badges
                    .connect(relayer)
                    .acceptInviteWithSig(
                        bob.address,
                        alice.address,
                        inviteNonce,
                        inviteExpiry,
                        inviterSig,
                        deadline,
                        inviteeSig
                    )
            )
                .to.emit(badges, "UserInvited")
                .withArgs(alice.address, bob.address, inviteNonce);

            expect(await badges.hasInvited(alice.address, bob.address)).to.be.true;
            expect(await badges.usedNonces(alice.address, inviteNonce)).to.be.true;
            expect(await badges.getInvitees(alice.address)).to.deep.equal([bob.address]);
            expect(await badges.nonces(bob.address)).to.equal(1n);
            expect(await badges.nonces(alice.address)).to.equal(0n);
        });

        it("supports sequential relayed actions sharing NoncesUpgradeable counter", async function () {
            const now = BigInt(await time.latest());
            const deadline = now + BigInt(ONE_HOUR);

            // Nonce 0: createProfileWithSig
            const sig0 = await signCreateProfile(bob, bob.address, "ipfs://bob-1", 0n, deadline);
            await badges.connect(relayer).createProfileWithSig(bob.address, "ipfs://bob-1", deadline, sig0);
            const pid = await badges.profileBadgeId(bob.address);

            // Nonce 1: updateProfileURIWithSig
            const sig1 = await signUpdateProfileURI(bob, bob.address, pid, "ipfs://bob-2", 1n, deadline);
            await badges.connect(relayer).updateProfileURIWithSig(bob.address, pid, "ipfs://bob-2", deadline, sig1);

            // Nonce 2: acceptInviteWithSig
            const inviteExpiry = now + BigInt(SEVEN_DAYS);
            const inviterSig = await signInvite(alice, alice.address, bob.address, 7n, inviteExpiry);
            const sig2 = await signAcceptInvite(bob, bob.address, alice.address, 7n, inviteExpiry, 2n, deadline);
            await badges
                .connect(relayer)
                .acceptInviteWithSig(bob.address, alice.address, 7n, inviteExpiry, inviterSig, deadline, sig2);

            expect(await badges.nonces(bob.address)).to.equal(3n);
            expect(await badges.uri(pid)).to.equal("ipfs://bob-2");
            expect(await badges.hasInvited(alice.address, bob.address)).to.be.true;
        });

        it("accepts signatures exactly at deadline boundary (block.timestamp == deadline)", async function () {
            const deadline = BigInt(await time.latest()) + 120n;
            const sig = await signCreateProfile(alice, alice.address, "ipfs://exact", 0n, deadline);

            await time.setNextBlockTimestamp(deadline);
            await expect(
                badges.connect(relayer).createProfileWithSig(alice.address, "ipfs://exact", deadline, sig)
            ).to.not.be.reverted;
        });
    });

    // ─── Validation, Replay, Expiry, Zero-Address ─────────────────────────────

    describe("Signature validation, replay protection, expiry, and zero-address checks", function () {
        it("rejects replay of updateProfileURIWithSig with same signature", async function () {
            await badges.connect(alice).createProfile("ipfs://v1");
            const pid = await badges.profileBadgeId(alice.address);
            const deadline = BigInt(await time.latest()) + BigInt(ONE_HOUR);
            const sig = await signUpdateProfileURI(alice, alice.address, pid, "ipfs://v2", 0n, deadline);

            await badges.connect(relayer).updateProfileURIWithSig(alice.address, pid, "ipfs://v2", deadline, sig);

            await expect(
                badges.connect(relayer).updateProfileURIWithSig(alice.address, pid, "ipfs://v2", deadline, sig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");
        });

        it("rejects replay of createProfileWithSig and acceptInviteWithSig", async function () {
            const now = BigInt(await time.latest());
            const deadline = now + BigInt(ONE_HOUR);

            const createSig = await signCreateProfile(alice, alice.address, "ipfs://a", 0n, deadline);
            await badges.connect(relayer).createProfileWithSig(alice.address, "ipfs://a", deadline, createSig);
            await expect(
                badges.connect(relayer).createProfileWithSig(alice.address, "ipfs://a", deadline, createSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");

            const inviteExpiry = now + BigInt(SEVEN_DAYS);
            const inviterSig = await signInvite(alice, alice.address, bob.address, 1n, inviteExpiry);
            const inviteeSig = await signAcceptInvite(bob, bob.address, alice.address, 1n, inviteExpiry, 0n, deadline);
            await badges
                .connect(relayer)
                .acceptInviteWithSig(bob.address, alice.address, 1n, inviteExpiry, inviterSig, deadline, inviteeSig);
            await expect(
                badges
                    .connect(relayer)
                    .acceptInviteWithSig(bob.address, alice.address, 1n, inviteExpiry, inviterSig, deadline, inviteeSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");
        });

        it("rejects wrong signer for all three *WithSig functions", async function () {
            const now = BigInt(await time.latest());
            const deadline = now + BigInt(ONE_HOUR);

            const badCreateSig = await signCreateProfile(bob, alice.address, "ipfs://a", 0n, deadline);
            await expect(
                badges.connect(relayer).createProfileWithSig(alice.address, "ipfs://a", deadline, badCreateSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");

            await badges.connect(alice).createProfile("ipfs://a");
            const pid = await badges.profileBadgeId(alice.address);
            const badUpdateSig = await signUpdateProfileURI(bob, alice.address, pid, "ipfs://hack", 0n, deadline);
            await expect(
                badges.connect(relayer).updateProfileURIWithSig(alice.address, pid, "ipfs://hack", deadline, badUpdateSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");

            const inviteExpiry = now + BigInt(SEVEN_DAYS);
            const inviterSig = await signInvite(alice, alice.address, bob.address, 1n, inviteExpiry);
            const badInviteeSig = await signAcceptInvite(carol, bob.address, alice.address, 1n, inviteExpiry, 0n, deadline);
            await expect(
                badges
                    .connect(relayer)
                    .acceptInviteWithSig(bob.address, alice.address, 1n, inviteExpiry, inviterSig, deadline, badInviteeSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");
        });

        it("rejects tampered parameters (URI, id, deadline, inviter, inviteNonce, inviteExpiry)", async function () {
            const now = BigInt(await time.latest());
            const deadline = now + BigInt(ONE_HOUR);

            const createSig = await signCreateProfile(alice, alice.address, "ipfs://a", 0n, deadline);
            await expect(
                badges.connect(relayer).createProfileWithSig(alice.address, "ipfs://tampered", deadline, createSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");
            await expect(
                badges.connect(relayer).createProfileWithSig(alice.address, "ipfs://a", deadline + 1n, createSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");

            await badges.connect(alice).createProfile("ipfs://a");
            const pid = await badges.profileBadgeId(alice.address);
            const updateSig = await signUpdateProfileURI(alice, alice.address, pid, "ipfs://v2", 0n, deadline);
            await expect(
                badges.connect(relayer).updateProfileURIWithSig(alice.address, pid, "ipfs://tampered", deadline, updateSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");
            await expect(
                badges.connect(relayer).updateProfileURIWithSig(alice.address, pid + 1n, "ipfs://v2", deadline, updateSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");

            const inviteExpiry = now + BigInt(SEVEN_DAYS);
            const inviterSig = await signInvite(alice, alice.address, bob.address, 1n, inviteExpiry);
            const inviteeSig = await signAcceptInvite(bob, bob.address, alice.address, 1n, inviteExpiry, 0n, deadline);
            await expect(
                badges
                    .connect(relayer)
                    .acceptInviteWithSig(bob.address, alice.address, 2n, inviteExpiry, inviterSig, deadline, inviteeSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");
        });

        it("rejects expired deadline for all three *WithSig functions", async function () {
            await badges.connect(alice).createProfile("ipfs://a");
            const pid = await badges.profileBadgeId(alice.address);

            const now = BigInt(await time.latest());
            const shortDeadline = now + 60n;
            const inviteExpiry = now + BigInt(SEVEN_DAYS);

            const createSig = await signCreateProfile(bob, bob.address, "ipfs://b", 0n, shortDeadline);
            const updateSig = await signUpdateProfileURI(alice, alice.address, pid, "ipfs://a2", 0n, shortDeadline);
            const inviterSig = await signInvite(alice, alice.address, bob.address, 1n, inviteExpiry);
            const inviteeSig = await signAcceptInvite(bob, bob.address, alice.address, 1n, inviteExpiry, 0n, shortDeadline);

            await time.increase(61);

            await expect(
                badges.connect(relayer).createProfileWithSig(bob.address, "ipfs://b", shortDeadline, createSig)
            ).to.be.revertedWithCustomError(badges, "SignatureExpired");

            await expect(
                badges.connect(relayer).updateProfileURIWithSig(alice.address, pid, "ipfs://a2", shortDeadline, updateSig)
            ).to.be.revertedWithCustomError(badges, "SignatureExpired");

            await expect(
                badges
                    .connect(relayer)
                    .acceptInviteWithSig(bob.address, alice.address, 1n, inviteExpiry, inviterSig, shortDeadline, inviteeSig)
            ).to.be.revertedWithCustomError(badges, "SignatureExpired");
        });

        it("rejects wrong nonce for all three *WithSig functions", async function () {
            const now = BigInt(await time.latest());
            const deadline = now + BigInt(ONE_HOUR);

            // Signed with nonce 1 when current nonce is 0
            const sig = await signCreateProfile(alice, alice.address, "ipfs://a", 1n, deadline);
            await expect(
                badges.connect(relayer).createProfileWithSig(alice.address, "ipfs://a", deadline, sig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");

            await badges.connect(alice).createProfile("ipfs://a");
            const pid = await badges.profileBadgeId(alice.address);
            const updateSig = await signUpdateProfileURI(alice, alice.address, pid, "ipfs://a2", 5n, deadline);
            await expect(
                badges.connect(relayer).updateProfileURIWithSig(alice.address, pid, "ipfs://a2", deadline, updateSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");

            const inviteExpiry = now + BigInt(SEVEN_DAYS);
            const inviterSig = await signInvite(alice, alice.address, bob.address, 1n, inviteExpiry);
            const inviteeSig = await signAcceptInvite(bob, bob.address, alice.address, 1n, inviteExpiry, 2n, deadline);
            await expect(
                badges
                    .connect(relayer)
                    .acceptInviteWithSig(bob.address, alice.address, 1n, inviteExpiry, inviterSig, deadline, inviteeSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");
        });

        it("rejects zero address for user/invitee with InvalidAddress", async function () {
            const deadline = BigInt(await time.latest()) + BigInt(ONE_HOUR);

            await expect(
                badges.connect(relayer).createProfileWithSig(ethers.ZeroAddress, "ipfs://z", deadline, "0x")
            ).to.be.revertedWithCustomError(badges, "InvalidAddress");

            await expect(
                badges.connect(relayer).updateProfileURIWithSig(ethers.ZeroAddress, 11n, "ipfs://z", deadline, "0x")
            ).to.be.revertedWithCustomError(badges, "InvalidAddress");

            await expect(
                badges
                    .connect(relayer)
                    .acceptInviteWithSig(ethers.ZeroAddress, alice.address, 1n, deadline, "0x", deadline, "0x")
            ).to.be.revertedWithCustomError(badges, "InvalidAddress");
        });

        it("rejects wrong verifyingContract or chainId in EIP-712 domain", async function () {
            const deadline = BigInt(await time.latest()) + BigInt(ONE_HOUR);
            const wrongContractDomain = await getDomain(carol.address);
            const badContractSig = await signCreateProfile(
                alice,
                alice.address,
                "ipfs://a",
                0n,
                deadline,
                wrongContractDomain
            );
            await expect(
                badges.connect(relayer).createProfileWithSig(alice.address, "ipfs://a", deadline, badContractSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");

            const wrongChainDomain = await getDomain(undefined, 999999n);
            const badChainSig = await signCreateProfile(
                alice,
                alice.address,
                "ipfs://a",
                0n,
                deadline,
                wrongChainDomain
            );
            await expect(
                badges.connect(relayer).createProfileWithSig(alice.address, "ipfs://a", deadline, badChainSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");
        });

        it("enforces business-logic errors in *WithSig (ProfileAlreadyExists, NotProfileOwner, invite guards)", async function () {
            const now = BigInt(await time.latest());
            const deadline = now + BigInt(ONE_HOUR);

            // Second profile reverts with ProfileAlreadyExists and rolls back nonce
            await badges.connect(alice).createProfile("ipfs://a");
            const dupSig = await signCreateProfile(alice, alice.address, "ipfs://a2", 0n, deadline);
            await expect(
                badges.connect(relayer).createProfileWithSig(alice.address, "ipfs://a2", deadline, dupSig)
            ).to.be.revertedWithCustomError(badges, "ProfileAlreadyExists");
            expect(await badges.nonces(alice.address)).to.equal(0n);

            // updateProfileURIWithSig with id == 0 for user without profile reverts with NotProfileOwner
            const zeroIdSig = await signUpdateProfileURI(bob, bob.address, 0n, "ipfs://bad", 0n, deadline);
            await expect(
                badges.connect(relayer).updateProfileURIWithSig(bob.address, 0n, "ipfs://bad", deadline, zeroIdSig)
            ).to.be.revertedWithCustomError(badges, "NotProfileOwner");
            expect(await badges.nonces(bob.address)).to.equal(0n);

            // updateProfileURIWithSig for another user's profile reverts with NotProfileOwner
            const alicePid = await badges.profileBadgeId(alice.address);
            const wrongIdSig = await signUpdateProfileURI(bob, bob.address, alicePid, "ipfs://bad", 0n, deadline);
            await expect(
                badges.connect(relayer).updateProfileURIWithSig(bob.address, alicePid, "ipfs://bad", deadline, wrongIdSig)
            ).to.be.revertedWithCustomError(badges, "NotProfileOwner");

            // acceptInviteWithSig with expired inviter signature
            const expiredInvite = now - 1n;
            const invSigExp = await signInvite(alice, alice.address, bob.address, 1n, expiredInvite);
            const bobSigExp = await signAcceptInvite(bob, bob.address, alice.address, 1n, expiredInvite, 0n, deadline);
            await expect(
                badges
                    .connect(relayer)
                    .acceptInviteWithSig(bob.address, alice.address, 1n, expiredInvite, invSigExp, deadline, bobSigExp)
            ).to.be.revertedWithCustomError(badges, "SignatureExpired");

            // acceptInviteWithSig with invalid inviter signature
            const inviteExpiry = now + BigInt(SEVEN_DAYS);
            const wrongInviterSig = await signInvite(carol, alice.address, bob.address, 1n, inviteExpiry);
            const bobSigOk = await signAcceptInvite(bob, bob.address, alice.address, 1n, inviteExpiry, 0n, deadline);
            await expect(
                badges
                    .connect(relayer)
                    .acceptInviteWithSig(bob.address, alice.address, 1n, inviteExpiry, wrongInviterSig, deadline, bobSigOk)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");

            // acceptInviteWithSig self-invitation
            const selfInvSig = await signInvite(alice, alice.address, alice.address, 1n, inviteExpiry);
            const selfAccSig = await signAcceptInvite(alice, alice.address, alice.address, 1n, inviteExpiry, 0n, deadline);
            await expect(
                badges
                    .connect(relayer)
                    .acceptInviteWithSig(alice.address, alice.address, 1n, inviteExpiry, selfInvSig, deadline, selfAccSig)
            ).to.be.revertedWithCustomError(badges, "SelfInvitation");

            // acceptInviteWithSig with zero inviter reverts with InvalidAddress
            const zeroInvAccSig = await signAcceptInvite(bob, bob.address, ethers.ZeroAddress, 1n, inviteExpiry, 0n, deadline);
            await expect(
                badges
                    .connect(relayer)
                    .acceptInviteWithSig(bob.address, ethers.ZeroAddress, 1n, inviteExpiry, "0x", deadline, zeroInvAccSig)
            ).to.be.revertedWithCustomError(badges, "InvalidAddress");
        });
    });

    // ─── ERC-1271 Smart Contract Wallet (Mock Safe) ───────────────────────────

    describe("ERC-1271 smart contract signers (mock Safe)", function () {
        let singleSafe: MockERC1271Wallet;
        let multisigSafe: MockERC1271Wallet;

        beforeEach(async function () {
            const WalletFactory = await ethers.getContractFactory("MockERC1271Wallet");
            singleSafe = (await WalletFactory.deploy(alice.address, ethers.ZeroAddress)) as unknown as MockERC1271Wallet;
            await singleSafe.waitForDeployment();

            multisigSafe = (await WalletFactory.deploy(alice.address, bob.address)) as unknown as MockERC1271Wallet;
            await multisigSafe.waitForDeployment();
        });

        it("supports single-owner ERC-1271 wallet for createProfileWithSig, updateProfileURIWithSig, and acceptInviteWithSig", async function () {
            const safeAddr = await singleSafe.getAddress();
            const now = BigInt(await time.latest());
            const deadline = now + BigInt(ONE_HOUR);

            // createProfileWithSig
            const createSig = await signCreateProfile(alice, safeAddr, "ipfs://safe-1", 0n, deadline);
            await expect(
                badges.connect(relayer).createProfileWithSig(safeAddr, "ipfs://safe-1", deadline, createSig)
            )
                .to.emit(badges, "BadgeCreated")
                .withArgs(11n, "Profile", false, false, safeAddr);

            const pid = await badges.profileBadgeId(safeAddr);
            expect(await badges.balanceOf(safeAddr, pid)).to.equal(1n);

            // updateProfileURIWithSig
            const updateSig = await signUpdateProfileURI(alice, safeAddr, pid, "ipfs://safe-2", 1n, deadline);
            await badges.connect(relayer).updateProfileURIWithSig(safeAddr, pid, "ipfs://safe-2", deadline, updateSig);
            expect(await badges.uri(pid)).to.equal("ipfs://safe-2");

            // acceptInviteWithSig (Safe as invitee)
            const inviteExpiry = now + BigInt(SEVEN_DAYS);
            const inviterSig = await signInvite(carol, carol.address, safeAddr, 10n, inviteExpiry);
            const inviteeSig = await signAcceptInvite(alice, safeAddr, carol.address, 10n, inviteExpiry, 2n, deadline);
            await expect(
                badges
                    .connect(relayer)
                    .acceptInviteWithSig(safeAddr, carol.address, 10n, inviteExpiry, inviterSig, deadline, inviteeSig)
            )
                .to.emit(badges, "UserInvited")
                .withArgs(carol.address, safeAddr, 10n);
        });

        it("supports 2-of-2 multi-sig ERC-1271 wallet (130-byte signature) as both user and inviter", async function () {
            const safeAddr = await multisigSafe.getAddress();
            const now = BigInt(await time.latest());
            const deadline = now + BigInt(ONE_HOUR);
            const inviteExpiry = now + BigInt(SEVEN_DAYS);

            // 130-byte concatenated signature for createProfileWithSig
            const s1 = await signCreateProfile(alice, safeAddr, "ipfs://msig-1", 0n, deadline);
            const s2 = await signCreateProfile(bob, safeAddr, "ipfs://msig-1", 0n, deadline);
            const msigCreate = ethers.concat([s1, s2]);
            expect(ethers.getBytes(msigCreate).length).to.equal(130);

            await badges.connect(relayer).createProfileWithSig(safeAddr, "ipfs://msig-1", deadline, msigCreate);
            expect(await badges.profileBadgeId(safeAddr)).to.equal(11n);

            // 2-of-2 Safe as INVITER via direct acceptInvite
            const inv1 = await signInvite(alice, safeAddr, carol.address, 1n, inviteExpiry);
            const inv2 = await signInvite(bob, safeAddr, carol.address, 1n, inviteExpiry);
            const msigInv = ethers.concat([inv1, inv2]);

            await expect(badges.connect(carol).acceptInvite(safeAddr, 1n, inviteExpiry, msigInv))
                .to.emit(badges, "UserInvited")
                .withArgs(safeAddr, carol.address, 1n);

            // 2-of-2 Safe as INVITER via relayed acceptInviteWithSig
            const inv1b = await signInvite(alice, safeAddr, dave.address, 2n, inviteExpiry);
            const inv2b = await signInvite(bob, safeAddr, dave.address, 2n, inviteExpiry);
            const msigInvB = ethers.concat([inv1b, inv2b]);
            const daveSig = await signAcceptInvite(dave, dave.address, safeAddr, 2n, inviteExpiry, 0n, deadline);

            await expect(
                badges
                    .connect(relayer)
                    .acceptInviteWithSig(dave.address, safeAddr, 2n, inviteExpiry, msigInvB, deadline, daveSig)
            )
                .to.emit(badges, "UserInvited")
                .withArgs(safeAddr, dave.address, 2n);
        });

        it("rejects invalid, rejected, or reverting ERC-1271 signatures with InvalidSignature", async function () {
            const safeAddr = await singleSafe.getAddress();
            const deadline = BigInt(await time.latest()) + BigInt(ONE_HOUR);

            // Signed by non-owner
            const wrongOwnerSig = await signCreateProfile(carol, safeAddr, "ipfs://bad", 0n, deadline);
            await expect(
                badges.connect(relayer).createProfileWithSig(safeAddr, "ipfs://bad", deadline, wrongOwnerSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");

            // Signed by owner, but wallet rejects all
            const validOwnerSig = await signCreateProfile(alice, safeAddr, "ipfs://ok", 0n, deadline);
            await singleSafe.setRejectAll(true);
            await expect(
                badges.connect(relayer).createProfileWithSig(safeAddr, "ipfs://ok", deadline, validOwnerSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");

            // Wallet reverts inside isValidSignature — must still revert cleanly with InvalidSignature
            await singleSafe.setRejectAll(false);
            await singleSafe.setRevertOnCheck(true);
            await expect(
                badges.connect(relayer).createProfileWithSig(safeAddr, "ipfs://ok", deadline, validOwnerSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");
        });
    });

    // ─── EIP-7702-Style Delegated EOAs (ECDSA-first) ──────────────────────────

    describe("EIP-7702-style delegated EOAs (ECDSA-first beats broken/missing 1271)", function () {
        async function attachDelegateCode(eoaAddress: string, contractName: string) {
            const factory = await ethers.getContractFactory(contractName);
            const deployed = await factory.deploy();
            await deployed.waitForDeployment();
            const runtimeCode = await ethers.provider.getCode(await deployed.getAddress());
            await network.provider.send("hardhat_setCode", [eoaAddress, runtimeCode]);
            expect(await ethers.provider.getCode(eoaAddress)).to.equal(runtimeCode);
        }

        it("succeeds for EOA with code that REVERTS on isValidSignature (all *WithSig + inviter)", async function () {
            await attachDelegateCode(alice.address, "MockReverting1271Delegate");

            // Sanity check: calling isValidSignature directly on alice reverts
            const erc1271 = new ethers.Contract(
                alice.address,
                ["function isValidSignature(bytes32,bytes) view returns (bytes4)"],
                ethers.provider
            );
            await expect(erc1271.isValidSignature(ethers.ZeroHash, "0x")).to.be.reverted;

            const now = BigInt(await time.latest());
            const deadline = now + BigInt(ONE_HOUR);
            const inviteExpiry = now + BigInt(SEVEN_DAYS);

            // 1. createProfileWithSig
            const createSig = await signCreateProfile(alice, alice.address, "ipfs://7702-1", 0n, deadline);
            await badges.connect(relayer).createProfileWithSig(alice.address, "ipfs://7702-1", deadline, createSig);
            const pid = await badges.profileBadgeId(alice.address);
            expect(await badges.balanceOf(alice.address, pid)).to.equal(1n);

            // 2. updateProfileURIWithSig
            const updateSig = await signUpdateProfileURI(alice, alice.address, pid, "ipfs://7702-2", 1n, deadline);
            await badges.connect(relayer).updateProfileURIWithSig(alice.address, pid, "ipfs://7702-2", deadline, updateSig);
            expect(await badges.uri(pid)).to.equal("ipfs://7702-2");

            // 3. acceptInviteWithSig as invitee
            const inviterSig = await signInvite(bob, bob.address, alice.address, 1n, inviteExpiry);
            const inviteeSig = await signAcceptInvite(alice, alice.address, bob.address, 1n, inviteExpiry, 2n, deadline);
            await badges
                .connect(relayer)
                .acceptInviteWithSig(alice.address, bob.address, 1n, inviteExpiry, inviterSig, deadline, inviteeSig);
            expect(await badges.hasInvited(bob.address, alice.address)).to.be.true;

            // 4. 7702-style EOA as INVITER (direct acceptInvite and relayed acceptInviteWithSig)
            const aliceInvCarol = await signInvite(alice, alice.address, carol.address, 10n, inviteExpiry);
            await expect(badges.connect(carol).acceptInvite(alice.address, 10n, inviteExpiry, aliceInvCarol))
                .to.emit(badges, "UserInvited")
                .withArgs(alice.address, carol.address, 10n);

            const aliceInvDave = await signInvite(alice, alice.address, dave.address, 11n, inviteExpiry);
            const daveAccSig = await signAcceptInvite(dave, dave.address, alice.address, 11n, inviteExpiry, 0n, deadline);
            await expect(
                badges
                    .connect(relayer)
                    .acceptInviteWithSig(dave.address, alice.address, 11n, inviteExpiry, aliceInvDave, deadline, daveAccSig)
            )
                .to.emit(badges, "UserInvited")
                .withArgs(alice.address, dave.address, 11n);
        });

        it("succeeds for EOA with code that returns invalid 1271 magic (0xffffffff), and still rejects bad ECDSA", async function () {
            await attachDelegateCode(bob.address, "MockRejecting1271Delegate");

            const deadline = BigInt(await time.latest()) + BigInt(ONE_HOUR);

            // Invalid ECDSA signature still fails
            const badSig = await signCreateProfile(carol, bob.address, "ipfs://bad", 0n, deadline);
            await expect(
                badges.connect(relayer).createProfileWithSig(bob.address, "ipfs://bad", deadline, badSig)
            ).to.be.revertedWithCustomError(badges, "InvalidSignature");

            // Valid ECDSA signature succeeds
            const goodSig = await signCreateProfile(bob, bob.address, "ipfs://good", 0n, deadline);
            await badges.connect(relayer).createProfileWithSig(bob.address, "ipfs://good", deadline, goodSig);
            expect(await badges.profileBadgeId(bob.address)).to.equal(11n);
        });
    });

    // ─── Security Tests for _update Profile Mint Rule ─────────────────────────

    describe("Security: _update profile mint authorization rule", function () {
        it("blocks minting a profile badge twice or to another address via mint, mintBatch, mintToMultiple, and COMMUNITY_MANAGER_ROLE", async function () {
            const deadline = BigInt(await time.latest()) + BigInt(ONE_HOUR);
            const sig = await signCreateProfile(alice, alice.address, "ipfs://alice", 0n, deadline);
            await badges.connect(relayer).createProfileWithSig(alice.address, "ipfs://alice", deadline, sig);
            const pid = await badges.profileBadgeId(alice.address);

            // Direct mint by owner, relayer, or third party to alice or bob (including amount 0 and amount > 1)
            await expect(badges.connect(alice).mint(alice.address, pid, 1, "0x"))
                .to.be.revertedWithCustomError(badges, "ProfileMustBeUnique");
            await expect(badges.connect(alice).mint(alice.address, pid, 0, "0x"))
                .to.be.revertedWithCustomError(badges, "ProfileMustBeUnique");
            await expect(badges.connect(alice).mint(alice.address, pid, 2, "0x"))
                .to.be.revertedWithCustomError(badges, "ProfileMustBeUnique");
            await expect(badges.connect(relayer).mint(alice.address, pid, 1, "0x"))
                .to.be.revertedWithCustomError(badges, "ProfileMustBeUnique");
            await expect(badges.connect(bob).mint(bob.address, pid, 1, "0x"))
                .to.be.revertedWithCustomError(badges, "ProfileMustBeUnique");
            await expect(badges.connect(alice).mint(bob.address, pid, 1, "0x"))
                .to.be.revertedWithCustomError(badges, "ProfileMustBeUnique");

            // mintBatch containing a profile badge alongside a public badge
            await badges.createBadge("Public", false, false, ethers.ZeroAddress, "ipfs://pub", [2n], [], [], [owner.address]);
            const pubId = await badges.nextTokenId();

            await expect(badges.connect(alice).mintBatch(alice.address, [pubId, pid], [1, 1], "0x"))
                .to.be.revertedWithCustomError(badges, "ProfileMustBeUnique");
            await expect(badges.connect(bob).mintBatch(bob.address, [pubId, pid], [1, 1], "0x"))
                .to.be.revertedWithCustomError(badges, "ProfileMustBeUnique");

            // mintToMultiple
            await expect(badges.connect(alice).mintToMultiple([alice.address, bob.address], pid, 1, "0x"))
                .to.be.revertedWithCustomError(badges, "ProfileMustBeUnique");

            // COMMUNITY_MANAGER_ROLE (Registry) path cannot mint a profile badge
            const COMMUNITY_MANAGER_ROLE = await badges.COMMUNITY_MANAGER_ROLE();
            await badges.grantRole(COMMUNITY_MANAGER_ROLE, dave.address);

            const badgeInfo = await badges.badges(pid);
            expect(badgeInfo.isCommunityBadge).to.be.false;

            await expect(badges.connect(dave).mint(alice.address, pid, 1, "0x"))
                .to.be.revertedWithCustomError(badges, "ProfileMustBeUnique");
            await expect(badges.connect(dave).mint(bob.address, pid, 1, "0x"))
                .to.be.revertedWithCustomError(badges, "ProfileMustBeUnique");
            await expect(badges.connect(dave).mintBatch(bob.address, [pid], [1], "0x"))
                .to.be.revertedWithCustomError(badges, "ProfileMustBeUnique");

            // Profile badge remains soulbound and non-burnable
            await expect(badges.connect(alice).safeTransferFrom(alice.address, bob.address, pid, 1, "0x"))
                .to.be.revertedWithCustomError(badges, "TransferNotAuthorized");
            await expect(badges.connect(alice).burn(alice.address, pid, 1))
                .to.be.revertedWithCustomError(badges, "BurnNotAuthorized");
        });

        it("blocks reentrant mint/mintBatch inside onERC1155Received during createProfileWithSig", async function () {
            const ReentrantFactory = await ethers.getContractFactory("MockReentrant1271Wallet");
            const reentrantWallet = await ReentrantFactory.deploy(
                alice.address,
                await badges.getAddress(),
                bob.address
            );
            await reentrantWallet.waitForDeployment();
            const walletAddr = await reentrantWallet.getAddress();

            const deadline = BigInt(await time.latest()) + BigInt(ONE_HOUR);
            const sig = await signCreateProfile(alice, walletAddr, "ipfs://reentrant-withsig", 0n, deadline);

            await badges.connect(relayer).createProfileWithSig(walletAddr, "ipfs://reentrant-withsig", deadline, sig);

            const pid = await badges.profileBadgeId(walletAddr);
            expect(await (badges as any)["totalSupply(uint256)"](pid)).to.equal(1n);
            expect(await badges.balanceOf(walletAddr, pid)).to.equal(1n);
            expect(await badges.balanceOf(bob.address, pid)).to.equal(0n);
            expect(await reentrantWallet.reentryAttempted()).to.be.true;
            expect(await reentrantWallet.mintToSelfSucceeded()).to.be.false;
            expect(await reentrantWallet.mintToAttackerSucceeded()).to.be.false;
            expect(await reentrantWallet.mintBatchSucceeded()).to.be.false;
        });
    });

    // ─── Backward Compatibility ───────────────────────────────────────────────

    describe("Backward compatibility of existing external functions", function () {
        it("createProfile, updateProfileURI, and acceptInvite preserve exact behavior", async function () {
            // createProfile emits BadgeCreated with creator == msg.sender
            await expect(badges.connect(alice).createProfile("ipfs://direct-1"))
                .to.emit(badges, "BadgeCreated")
                .withArgs(11n, "Profile", false, false, alice.address)
                .and.to.emit(badges, "ProfileCreated")
                .withArgs(alice.address, 11n);

            // updateProfileURI works for owner and rejects id == 0 for non-profile user
            await badges.connect(alice).updateProfileURI(11n, "ipfs://direct-2");
            expect(await badges.uri(11n)).to.equal("ipfs://direct-2");
            await expect(badges.connect(bob).updateProfileURI(0n, "ipfs://bad"))
                .to.be.revertedWithCustomError(badges, "NotProfileOwner");

            // acceptInvite works directly
            const expiry = BigInt(await time.latest()) + BigInt(SEVEN_DAYS);
            const sig = await signInvite(alice, alice.address, bob.address, 99n, expiry);
            await expect(badges.connect(bob).acceptInvite(alice.address, 99n, expiry, sig))
                .to.emit(badges, "UserInvited")
                .withArgs(alice.address, bob.address, 99n);
        });
    });

    // ─── Storage Layout & UUPS Upgrade Validation (V1 -> V2) ──────────────────

    describe("Storage layout & UUPS upgrade from V1 (origin/main)", function () {
        it("passes OZ validateUpgrade, preserves all V1 state, and enables *WithSig + pre-upgrade invites", async function () {
            const V1Factory = await ethers.getContractFactory("SocietyProtocolBadgesV1");
            const V2Factory = await ethers.getContractFactory("SocietyProtocolBadges");

            // 1. Deploy V1 proxy (exact origin/main storage layout)
            const v1 = (await upgrades.deployProxy(V1Factory, [], {
                initializer: "initialize",
                kind: "uups",
            })) as unknown as SocietyProtocolBadgesV1;
            await v1.waitForDeployment();
            const proxyAddr = await v1.getAddress();

            // 2. Populate V1 state before upgrade
            await v1.connect(alice).createProfile("ipfs://v1-alice");
            const alicePid = await v1.profileBadgeId(alice.address);

            await v1.createBadge(
                "Member Badge",
                true,
                false,
                ethers.ZeroAddress,
                "ipfs://member",
                [2n],
                [1n],
                [],
                [owner.address]
            );
            const memberBadgeId = await v1.nextTokenId();
            await v1.connect(alice).mint(alice.address, memberBadgeId, 3, "0x");

            // Invite accepted under V1
            const now = BigInt(await time.latest());
            const v1Expiry = now + BigInt(SEVEN_DAYS);
            const domain = await getDomain(proxyAddr);
            const invBob = await signInvite(alice, alice.address, bob.address, 1n, v1Expiry, domain);
            await v1.connect(bob).acceptInvite(alice.address, 1n, v1Expiry, invBob);

            // Pending invite signed under V1 (to be accepted AFTER upgrade!)
            const pendingInvCarol = await signInvite(alice, alice.address, carol.address, 2n, v1Expiry, domain);

            const preUpgradeNextTokenId = await v1.nextTokenId();

            // 3. Validate upgrade safety with OpenZeppelin Upgrades plugin
            await upgrades.validateUpgrade(proxyAddr, V2Factory, { kind: "uups" });

            // 4. Execute UUPS upgrade
            const v2 = (await upgrades.upgradeProxy(proxyAddr, V2Factory)) as unknown as SocietyProtocolBadges;
            await v2.waitForDeployment();

            // 5. Verify ALL V1 state is intact
            expect(await v2.nextTokenId()).to.equal(preUpgradeNextTokenId);
            expect(await v2.profileBadgeId(alice.address)).to.equal(alicePid);
            expect(await v2.isProfileBadge(alicePid)).to.be.true;
            expect(await v2.uri(alicePid)).to.equal("ipfs://v1-alice");
            expect(await v2.balanceOf(alice.address, alicePid)).to.equal(1n);
            expect(await v2.balanceOf(alice.address, memberBadgeId)).to.equal(3n);
            expect(await (v2 as any)["totalSupply(uint256)"](memberBadgeId)).to.equal(3n);
            expect(await v2.hasInvited(alice.address, bob.address)).to.be.true;
            expect(await v2.usedNonces(alice.address, 1n)).to.be.true;
            expect(await v2.getInvitees(alice.address)).to.deep.equal([bob.address]);
            expect(await v2.hasRole(await v2.DEFAULT_ADMIN_ROLE(), owner.address)).to.be.true;
            expect(await v2.hasRole(await v2.CONTRACT_UPGRADER_ROLE(), owner.address)).to.be.true;

            // 6. Verify NoncesUpgradeable ERC-7201 namespace starts at 0 and works cleanly
            expect(await v2.nonces(alice.address)).to.equal(0n);
            expect(await v2.nonces(carol.address)).to.equal(0n);

            const deadline = BigInt(await time.latest()) + BigInt(ONE_HOUR);

            // Existing V1 profile owner can update URI via *WithSig
            const updateSig = await signUpdateProfileURI(alice, alice.address, alicePid, "ipfs://v2-alice", 0n, deadline, domain);
            await v2.connect(relayer).updateProfileURIWithSig(alice.address, alicePid, "ipfs://v2-alice", deadline, updateSig);
            expect(await v2.uri(alicePid)).to.equal("ipfs://v2-alice");
            expect(await v2.nonces(alice.address)).to.equal(1n);

            // Outstanding invite signed BEFORE upgrade still verifies under V2 via acceptInviteWithSig!
            const carolSig = await signAcceptInvite(carol, carol.address, alice.address, 2n, v1Expiry, 0n, deadline, domain);
            await expect(
                v2
                    .connect(relayer)
                    .acceptInviteWithSig(carol.address, alice.address, 2n, v1Expiry, pendingInvCarol, deadline, carolSig)
            )
                .to.emit(v2, "UserInvited")
                .withArgs(alice.address, carol.address, 2n);

            expect(await v2.hasInvited(alice.address, carol.address)).to.be.true;
            expect(await v2.getInvitees(alice.address)).to.deep.equal([bob.address, carol.address]);
        });

        it("simulates mainnet DAO Safe upgrade batch: grantRole -> upgradeToAndCall -> renounceRole", async function () {
            const V1Factory = await ethers.getContractFactory("SocietyProtocolBadgesV1");
            const V2Factory = await ethers.getContractFactory("SocietyProtocolBadges");

            // Deploy V1 proxy, then transfer admin to `safe` and strip upgrader from everyone (matching mainnet state)
            const v1 = (await upgrades.deployProxy(V1Factory, [], {
                initializer: "initialize",
                kind: "uups",
            })) as unknown as SocietyProtocolBadgesV1;
            await v1.waitForDeployment();
            const proxyAddr = await v1.getAddress();

            const safe = dave; // represents DAO Safe 0xdfdC...7579
            const DEFAULT_ADMIN_ROLE = await v1.DEFAULT_ADMIN_ROLE();
            const CONTRACT_UPGRADER_ROLE = await v1.CONTRACT_UPGRADER_ROLE();

            await v1.grantRole(DEFAULT_ADMIN_ROLE, safe.address);
            await v1.renounceRole(CONTRACT_UPGRADER_ROLE, owner.address);
            await v1.renounceRole(DEFAULT_ADMIN_ROLE, owner.address);

            expect(await v1.hasRole(DEFAULT_ADMIN_ROLE, safe.address)).to.be.true;
            expect(await v1.hasRole(CONTRACT_UPGRADER_ROLE, safe.address)).to.be.false;
            expect(await v1.hasRole(CONTRACT_UPGRADER_ROLE, owner.address)).to.be.false;

            // Deploy new V2 implementation (like prepareUpgrade)
            const newImplAddr = (await upgrades.prepareUpgrade(proxyAddr, V2Factory, { kind: "uups" })) as string;

            // Build the exact Safe Transaction Builder batch JSON using scripts/generate-safe-upgrade-batch.ts
            const batch = buildSafeUpgradeBatch({
                newImplementation: newImplAddr,
                proxyAddress: proxyAddr,
                safeAddress: safe.address,
                chainId: "1",
            });
            expect(batch.version).to.equal("1.0");
            expect(batch.chainId).to.equal("1");
            expect(batch.transactions).to.have.lengthOf(3);
            expect(batch.transactions.map((t) => t.contractMethod.name)).to.deep.equal([
                "grantRole",
                "upgradeToAndCall",
                "renounceRole",
            ]);

            // Execute the exact calldata from the generated Safe batch JSON
            for (const tx of batch.transactions) {
                await safe.sendTransaction({
                    to: tx.to,
                    data: tx.data,
                    value: BigInt(tx.value),
                });
            }

            // Also verify defaults match Mainnet DAO Safe & Mainnet Badges Proxy, and invalid impl guards work
            const mainnetDefaults = buildSafeUpgradeBatch({ newImplementation: newImplAddr });
            expect(mainnetDefaults.meta.createdFromSafeAddress).to.equal("0xdfdC9DBfDCd87F79636Ef8008B2Ccc5050F27579");
            expect(mainnetDefaults.transactions[0].to).to.equal("0x2313C0cDdc233c92d16c2cfE17DF5fDCcE556763");
            expect(mainnetDefaults.transactions[1].to).to.equal("0x2313C0cDdc233c92d16c2cfE17DF5fDCcE556763");
            expect(mainnetDefaults.transactions[2].to).to.equal("0x2313C0cDdc233c92d16c2cfE17DF5fDCcE556763");

            expect(() =>
                buildSafeUpgradeBatch({ newImplementation: "0x2313C0cDdc233c92d16c2cfE17DF5fDCcE556763" })
            ).to.throw("must not equal PROXY_ADDRESS");
            expect(() =>
                buildSafeUpgradeBatch({ newImplementation: "0xdfdC9DBfDCd87F79636Ef8008B2Ccc5050F27579" })
            ).to.throw("must not equal PROXY_ADDRESS");

            // Verify implementation updated and role state restored
            expect(await upgrades.erc1967.getImplementationAddress(proxyAddr)).to.equal(newImplAddr);
            expect(await v1.hasRole(DEFAULT_ADMIN_ROLE, safe.address)).to.be.true;
            expect(await v1.hasRole(CONTRACT_UPGRADER_ROLE, safe.address)).to.be.false;

            // Verify new *WithSig function works on upgraded proxy
            const v2 = V2Factory.attach(proxyAddr) as unknown as SocietyProtocolBadges;
            const deadline = BigInt(await time.latest()) + BigInt(ONE_HOUR);
            const domain = await getDomain(proxyAddr);
            const sig = await signCreateProfile(alice, alice.address, "ipfs://post-safe-upgrade", 0n, deadline, domain);
            await v2.connect(relayer).createProfileWithSig(alice.address, "ipfs://post-safe-upgrade", deadline, sig);
            expect(await v2.profileBadgeId(alice.address)).to.equal(11n);
        });
    });
});
