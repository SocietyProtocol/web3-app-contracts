# Society Protocol Contracts

Modular badge and community management system built with Solidity, Hardhat, and OpenZeppelin.

## Architecture

The system consists of several core components designed for flexibility and upgradeability:

1.  **SocietyProtocolBadges.sol**: Core ERC1155 badge system. Features UUPS upgradeability, access control, and a hooks system for custom mint, transfer, burn, and balance logic.
2.  **SocietyVipManager.sol**: Dynamic badge hook for personal VIP tiers based on staking and community VIP tiers based on owner-granted time-limited assignments.
3.  **CommunityRegistry.sol**: Community management hub that creates communities, creator/member badges, and additional community badges.
4.  **CommunityWrapper.sol**: A non-transferable ERC20 wrapper that derives balances from ERC1155 badges and is intended for Snapshot governance strategies.
5.  **CommunityWrapperFactory.sol**: A factory using the Clones pattern to deploy `CommunityWrapper` instances efficiently.

Detailed contract-by-contract notes are available in [docs/CONTRACTS.md](./docs/CONTRACTS.md).
Deployment order and dependency notes are available in [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md).

## Prerequisites

- Node.js (v20+ recommended)
- npm or yarn

## Setup

1.  Install dependencies:
    ```bash
    npm install
    ```
2.  Configuration:
    Copy `.env_example` to `.env` and fill in the required values:
    ```bash
    cp .env_example .env
    ```

## Development

### Compile
```bash
npx hardhat compile
```

### Test
Run the full test suite:
```bash
npx hardhat test
```

## Deployment

Deploying requires setting specific environment variables in `.env` or as command line prefixes.

### 1. Deploy Core Badges
```bash
npx hardhat run scripts/deploy-badges.ts --network <network>
```

### 2. Deploy VIP Manager
Deploy the VIP manager and create/configure the personal VIP tier badges:
```bash
STAKING_TOKEN_ADDRESS=0x... BADGES_CONTRACT_ADDRESS=0x... GOVERNOR_BADGE_ID=1 \
npx hardhat run scripts/deploy-vip-manager.ts --network <network>
```

### 3. Deploy Community System
Deploys the `CommunityWrapper` implementation and `CommunityWrapperFactory`:
```bash
BADGES_CONTRACT_ADDRESS=0x... \
npx hardhat run scripts/deploy-community-system.ts --network <network>
```

### 4. Deploy Community Registry
Deploys `CommunityRegistry` and grants it `COMMUNITY_MANAGER_ROLE` on `SocietyProtocolBadges`:
```bash
BADGES_ADDRESS=0x... FACTORY_ADDRESS=0x... \
npx hardhat run scripts/deploy-community-registry.ts --network <network>
```

### 5. Deploy Everything
For a full deployment flow, use:
```bash
npx hardhat run scripts/deploy-all.ts --network <network>
```

## Upgrading Contracts

All core contracts use the UUPS (Universal Upgradeable Proxy Standard) pattern.

### Upgrade Badges
```bash
PROXY_ADDRESS=0x... npx hardhat run scripts/upgrade-badges.ts --network <network>
```

### Upgrade VIP Manager
```bash
VIP_MANAGER_PROXY_ADDRESS=0x... npx hardhat run scripts/upgrade-vip-manager.ts --network <network>
```

### Upgrade Community Factory
```bash
FACTORY_PROXY_ADDRESS=0x... npx hardhat run scripts/upgrade-community-factory.ts --network <network>
```

## Deployed Contracts (Mainnet)

| Contract | Address |
|---|---|
| SPEC | `0x6AcD7735B3acF0DD677332a599FFfF71C18818BA` |
| SocietyProtocolBadges (proxy) | `0x2313C0cDdc233c92d16c2cfE17DF5fDCcE556763` |
| SocietyProtocolBadges (impl) | `0x924F6Bc77089e1aa0333BCF4a9f698112734a3c2` |
| CommunityWrapper (impl) | `0xc5934fF808e4D7b06d2f3D4fc722B7Cc543Be3E1` |
| CommunityWrapperFactory (proxy) | `0x84ffd2805af9d0946e02Fe19Cd1eE58228669B0e` |
| CommunityWrapperFactory (impl) | `0xF29a695E3002dCEd30DE82d1C53e5AE68195E939` |
| CommunityRegistry (proxy) | `0xEa008f15E1454C79D6AA7B95Dd3E1d39Ba32EB76` |
| CommunityRegistry (impl) | `0xBa7D6bD750f5D8Fe95c20738d8927BD999605fB4` |
| SocietyVipManager (proxy) | `0x884026e36e772d72beE641F6C0d78A875e867117` |
| SocietyVipManager (impl) | `0xA079Dbf5D09f3DcCBdE3f893860a88F0C6EBa9e6` |

## License
MIT
