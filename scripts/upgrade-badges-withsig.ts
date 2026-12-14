import { ethers, upgrades, run, network } from "hardhat";

/**
 * Prepares (and optionally executes on testnets) the UUPS upgrade of SocietyProtocolBadges
 * to the *WithSig implementation.
 *
 * Why forceImport against SocietyProtocolBadgesV1?
 * - There is no .openzeppelin/mainnet.json in the repo, and .openzeppelin/sepolia.json tracks a stale proxy.
 * - Both Sepolia (0xd2ce...4d00) and Mainnet (0x924f...a3c2) run byte-identical V1 code (20,805 bytes,
 *   matching `contracts/Legacy/SocietyProtocolBadgesV1.sol`).
 *
 * Usage:
 *   Prepare-only (default — safe for Mainnet and Sepolia; validates storage & deploys new implementation):
 *     PROXY_ADDRESS=0x... npx hardhat run scripts/upgrade-badges-withsig.ts --network sepolia
 *     PROXY_ADDRESS=0x... npx hardhat run scripts/upgrade-badges-withsig.ts --network mainnet
 *
 *   Direct execution (Sepolia only, where deployer holds CONTRACT_UPGRADER_ROLE):
 *     PROXY_ADDRESS=0x... EXECUTE_UPGRADE=true npx hardhat run scripts/upgrade-badges-withsig.ts --network sepolia
 *
 *   Skip Etherscan verification:
 *     SKIP_VERIFY=true PROXY_ADDRESS=0x... npx hardhat run scripts/upgrade-badges-withsig.ts --network sepolia
 */
async function main() {
    const rawProxyAddress = process.env.PROXY_ADDRESS;
    if (!rawProxyAddress || !ethers.isAddress(rawProxyAddress)) {
        throw new Error(
            "PROXY_ADDRESS env var must be set to a valid proxy address.\n" +
            "Usage: PROXY_ADDRESS=0x... [EXECUTE_UPGRADE=true] npx hardhat run scripts/upgrade-badges-withsig.ts --network <network>"
        );
    }

    const proxyAddress = ethers.getAddress(rawProxyAddress);
    const execute =
        process.env.EXECUTE_UPGRADE === "true" ||
        process.argv.includes("--execute");
    const skipVerify = process.env.SKIP_VERIFY === "true";

    const [signer] = await ethers.getSigners();
    const { chainId } = await ethers.provider.getNetwork();
    const isLiveNetwork = network.name !== "hardhat" && network.name !== "localhost";

    console.log("=== SocietyProtocolBadges *WithSig Upgrade ===");
    console.log("Network:       ", network.name, `(chainId ${chainId.toString()})`);
    console.log("Signer:        ", signer.address);
    console.log("Proxy address: ", proxyAddress);
    console.log("Mode:          ", execute ? "EXECUTE (forceImport + validateUpgrade + upgradeProxy)" : "PREPARE ONLY (forceImport + validateUpgrade + prepareUpgrade)");

    if (execute && chainId === 1n && process.env.ALLOW_MAINNET_DIRECT_UPGRADE !== "true") {
        throw new Error(
            "Refusing direct upgradeProxy execution on Mainnet (chainId 1). " +
            "Mainnet Badges is administered by the DAO Safe (0xdfdC9DBfDCd87F79636Ef8008B2Ccc5050F27579).\n" +
            "Run without EXECUTE_UPGRADE=true to deploy & verify the implementation, then run:\n" +
            "  NEW_IMPL_ADDRESS=<impl> npx ts-node scripts/generate-safe-upgrade-batch.ts"
        );
    }

    const currentImpl = await upgrades.erc1967.getImplementationAddress(proxyAddress);
    console.log("Current impl:  ", currentImpl);

    const V1Factory = await ethers.getContractFactory("SocietyProtocolBadgesV1");
    const V2Factory = await ethers.getContractFactory("SocietyProtocolBadges");

    // Step 1: Import the deployed V1 proxy into the local OpenZeppelin manifest
    console.log("\n[1/3] Running upgrades.forceImport against SocietyProtocolBadgesV1...");
    try {
        await upgrades.forceImport(proxyAddress, V1Factory, { kind: "uups" });
        console.log("forceImport succeeded.");
    } catch (err: any) {
        const msg = String(err?.message ?? err);
        if (msg.toLowerCase().includes("already registered") || msg.toLowerCase().includes("already imported")) {
            console.log("Proxy already registered in manifest; continuing.");
        } else {
            throw err;
        }
    }

    // Step 2: Validate storage layout & UUPS upgrade safety
    console.log("\n[2/3] Running upgrades.validateUpgrade...");
    await upgrades.validateUpgrade(proxyAddress, V2Factory, { kind: "uups" });
    console.log("validateUpgrade PASSED: storage layout is compatible.");

    // Step 3: Either prepareUpgrade (deploy impl only) or upgradeProxy (deploy impl + execute upgradeToAndCall)
    let newImplAddress: string;
    if (!execute) {
        console.log("\n[3/3] Running upgrades.prepareUpgrade (deploying new implementation only)...");
        const prepared = await upgrades.prepareUpgrade(proxyAddress, V2Factory, {
            kind: "uups",
            redeployImplementation: "always",
        });
        if (typeof prepared !== "string") {
            throw new Error(`Expected implementation address from prepareUpgrade, got: ${JSON.stringify(prepared)}`);
        }
        newImplAddress = ethers.getAddress(prepared);
        console.log("New implementation deployed at:", newImplAddress);
    } else {
        // Verify signer holds CONTRACT_UPGRADER_ROLE before broadcasting
        const proxy = V2Factory.attach(proxyAddress);
        const upgraderRole = await proxy.CONTRACT_UPGRADER_ROLE();
        const hasUpgrader = await proxy.hasRole(upgraderRole, signer.address);
        if (!hasUpgrader) {
            throw new Error(
                `Signer ${signer.address} does NOT hold CONTRACT_UPGRADER_ROLE (${upgraderRole}) on ${proxyAddress}.`
            );
        }

        console.log("\n[3/3] Running upgrades.upgradeProxy...");
        const upgraded = await upgrades.upgradeProxy(proxyAddress, V2Factory, {
            kind: "uups",
            redeployImplementation: "always",
        });
        await upgraded.waitForDeployment();
        const deployTx = upgraded.deploymentTransaction();
        if (deployTx && isLiveNetwork) {
            console.log("Waiting for 6 block confirmations...");
            await deployTx.wait(6);
        }
        newImplAddress = ethers.getAddress(
            await upgrades.erc1967.getImplementationAddress(proxyAddress)
        );
        console.log("Proxy upgraded! New implementation:", newImplAddress);
    }

    // Verify deployed runtime bytecode size
    const deployedCode = await ethers.provider.getCode(newImplAddress);
    const deployedBytes = (deployedCode.length - 2) / 2;
    console.log(`Deployed runtime bytecode size: ${deployedBytes} / 24576 bytes (headroom: ${24576 - deployedBytes} bytes)`);

    // Verify implementation contract on Etherscan (constructor takes no arguments)
    if (isLiveNetwork && !skipVerify) {
        console.log("\nVerifying implementation on Etherscan...");
        try {
            await run("verify:verify", {
                address: newImplAddress,
                constructorArguments: [],
            });
            console.log("Etherscan verification succeeded.");
        } catch (err: any) {
            const msg = String(err?.message ?? err);
            if (msg.toLowerCase().includes("already verified")) {
                console.log("Implementation is already verified on Etherscan.");
            } else {
                console.error("Etherscan verification failed:", err);
            }
        }
    }

    if (!execute) {
        console.log("\nNext steps:");
        if (chainId === 1n) {
            console.log(
                `  Generate the DAO Safe batch JSON:\n` +
                `    NEW_IMPL_ADDRESS=${newImplAddress} npx ts-node scripts/generate-safe-upgrade-batch.ts`
            );
        } else {
            console.log(
                `  To execute the upgrade on ${network.name} with the deployer key:\n` +
                `    PROXY_ADDRESS=${proxyAddress} EXECUTE_UPGRADE=true npx hardhat run scripts/upgrade-badges-withsig.ts --network ${network.name}`
            );
        }
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
