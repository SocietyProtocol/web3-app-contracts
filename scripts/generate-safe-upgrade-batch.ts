import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";

/**
 * Generates a Safe Transaction Builder v1.0 batch JSON for upgrading SocietyProtocolBadges
 * on Ethereum Mainnet via the DAO Safe.
 *
 * On Mainnet (verified 2026-12-14):
 * - DAO Safe (`societyprotocol.eth`): 0xdfdC9DBfDCd87F79636Ef8008B2Ccc5050F27579 holds DEFAULT_ADMIN_ROLE
 * - Nobody currently holds CONTRACT_UPGRADER_ROLE
 * - Mainnet Badges Proxy:             0x2313C0cDdc233c92d16c2cfE17DF5fDCcE556763
 *
 * Therefore the atomic Safe batch executes:
 *   1. grantRole(CONTRACT_UPGRADER_ROLE, Safe)
 *   2. upgradeToAndCall(newImplementation, "0x")
 *   3. renounceRole(CONTRACT_UPGRADER_ROLE, Safe)
 *
 * Usage:
 *   NEW_IMPL_ADDRESS=0x... npx ts-node scripts/generate-safe-upgrade-batch.ts
 *
 * Optional env overrides:
 *   PROXY_ADDRESS=0x2313C0cDdc233c92d16c2cfE17DF5fDCcE556763
 *   SAFE_ADDRESS=0xdfdC9DBfDCd87F79636Ef8008B2Ccc5050F27579
 *   CHAIN_ID=1
 *   OUTPUT_PATH=script-output/safe-upgrade-badges-withsig.mainnet.json
 */

const DEFAULT_DAO_SAFE = "0xdfdC9DBfDCd87F79636Ef8008B2Ccc5050F27579";
const DEFAULT_MAINNET_BADGES = "0x2313C0cDdc233c92d16c2cfE17DF5fDCcE556763";
const DEFAULT_CHAIN_ID = "1";
const DEFAULT_OUTPUT_PATH = "script-output/safe-upgrade-badges-withsig.mainnet.json";

const CONTRACT_UPGRADER_ROLE = ethers.id("CONTRACT_UPGRADER_ROLE");

const BADGES_UPGRADE_ABI = [
    "function grantRole(bytes32 role, address account)",
    "function upgradeToAndCall(address newImplementation, bytes data) payable",
    "function renounceRole(bytes32 role, address callerConfirmation)",
];

function requireValidAddress(label: string, value: string | undefined): string {
    if (!value || !ethers.isAddress(value)) {
        throw new Error(`${label} must be a valid Ethereum address (got: ${value ?? "<unset>"})`);
    }
    const checksummed = ethers.getAddress(value);
    if (checksummed === ethers.ZeroAddress) {
        throw new Error(`${label} cannot be the zero address`);
    }
    return checksummed;
}

export function buildSafeUpgradeBatch(params: {
    newImplementation: string;
    proxyAddress?: string;
    safeAddress?: string;
    chainId?: string;
    createdAt?: number;
}) {
    const newImpl = requireValidAddress("NEW_IMPL_ADDRESS", params.newImplementation);
    const proxy = requireValidAddress("PROXY_ADDRESS", params.proxyAddress ?? DEFAULT_MAINNET_BADGES);
    const safe = requireValidAddress("SAFE_ADDRESS", params.safeAddress ?? DEFAULT_DAO_SAFE);
    if (newImpl === proxy || newImpl === safe) {
        throw new Error(
            `NEW_IMPL_ADDRESS (${newImpl}) must not equal PROXY_ADDRESS (${proxy}) or SAFE_ADDRESS (${safe})`
        );
    }
    const chainId = params.chainId ?? DEFAULT_CHAIN_ID;
    const createdAt = params.createdAt ?? Date.now();

    const iface = new ethers.Interface(BADGES_UPGRADE_ABI);

    const grantRoleData = iface.encodeFunctionData("grantRole", [CONTRACT_UPGRADER_ROLE, safe]);
    const upgradeToAndCallData = iface.encodeFunctionData("upgradeToAndCall", [newImpl, "0x"]);
    const renounceRoleData = iface.encodeFunctionData("renounceRole", [CONTRACT_UPGRADER_ROLE, safe]);

    return {
        version: "1.0",
        chainId: String(chainId),
        createdAt,
        meta: {
            name: "Upgrade SocietyProtocolBadges to *WithSig (UUPS)",
            description:
                `Atomically grants CONTRACT_UPGRADER_ROLE to the DAO Safe (${safe}), ` +
                `upgrades SocietyProtocolBadges proxy (${proxy}) to implementation ${newImpl} ` +
                `(adds createProfileWithSig, updateProfileURIWithSig, acceptInviteWithSig with NoncesUpgradeable), ` +
                `and renounces CONTRACT_UPGRADER_ROLE.`,
            txBuilderVersion: "1.16.5",
            createdFromSafeAddress: safe,
            createdFromOwnerAddress: "",
        },
        transactions: [
            {
                to: proxy,
                value: "0",
                data: grantRoleData,
                contractMethod: {
                    inputs: [
                        { name: "role", type: "bytes32", internalType: "bytes32" },
                        { name: "account", type: "address", internalType: "address" },
                    ],
                    name: "grantRole",
                    payable: false,
                },
                contractInputsValues: {
                    role: CONTRACT_UPGRADER_ROLE,
                    account: safe,
                },
            },
            {
                to: proxy,
                value: "0",
                data: upgradeToAndCallData,
                contractMethod: {
                    inputs: [
                        { name: "newImplementation", type: "address", internalType: "address" },
                        { name: "data", type: "bytes", internalType: "bytes" },
                    ],
                    name: "upgradeToAndCall",
                    payable: true,
                },
                contractInputsValues: {
                    newImplementation: newImpl,
                    data: "0x",
                },
            },
            {
                to: proxy,
                value: "0",
                data: renounceRoleData,
                contractMethod: {
                    inputs: [
                        { name: "role", type: "bytes32", internalType: "bytes32" },
                        { name: "callerConfirmation", type: "address", internalType: "address" },
                    ],
                    name: "renounceRole",
                    payable: false,
                },
                contractInputsValues: {
                    role: CONTRACT_UPGRADER_ROLE,
                    callerConfirmation: safe,
                },
            },
        ],
    };
}

function main() {
    const newImplementation = process.env.NEW_IMPL_ADDRESS ?? process.argv[2];
    if (!newImplementation) {
        throw new Error(
            "NEW_IMPL_ADDRESS env var (or first CLI arg) is required.\n" +
            "Usage: NEW_IMPL_ADDRESS=0x... npx ts-node scripts/generate-safe-upgrade-batch.ts"
        );
    }

    const batch = buildSafeUpgradeBatch({
        newImplementation,
        proxyAddress: process.env.PROXY_ADDRESS,
        safeAddress: process.env.SAFE_ADDRESS,
        chainId: process.env.CHAIN_ID,
    });

    const outPath = path.resolve(process.env.OUTPUT_PATH ?? DEFAULT_OUTPUT_PATH);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(batch, null, 2) + "\n", "utf8");

    console.log("Generated Safe Transaction Builder batch:");
    console.log("  Output file:           ", outPath);
    console.log("  Chain ID:              ", batch.chainId);
    console.log("  DAO Safe:              ", batch.meta.createdFromSafeAddress);
    console.log("  Badges Proxy:          ", batch.transactions[0].to);
    console.log("  New Implementation:    ", batch.transactions[1].contractInputsValues.newImplementation);
    console.log("  CONTRACT_UPGRADER_ROLE:", CONTRACT_UPGRADER_ROLE);
    console.log("  Transactions:          ", batch.transactions.length);
    console.log("\nPre-signing checklist:");
    console.log("  1. Re-verify on-chain: hasRole(DEFAULT_ADMIN_ROLE, Safe) == true");
    console.log("  2. Re-verify on-chain: hasRole(CONTRACT_UPGRADER_ROLE, Safe) == false");
    console.log("  3. Confirm newImplementation is verified on Etherscan and passes upgrades.validateUpgrade.");
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(error);
        process.exitCode = 1;
    }
}
