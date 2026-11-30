#!/bin/bash
# Isobath rehearsal: deploys the contracts on a LOCAL copy of Elysium (Anvil fork) and hands out TEST funds.
# Nothing here touches the real chain. Start the copy first, in another Terminal tab:
#   anvil --fork-url https://rpc.elysium.kinetiq.xyz
# Then run:  bash rehearsal/deploy.sh   (from the isobath folder)
set -euo pipefail
export PATH="$PATH:$HOME/.foundry/bin"
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
RPC=http://127.0.0.1:8545

# Anvil's built-in TEST accounts (public keys, publicly known — never send real funds to them).
DEPLOYER=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
DEPLOYER_PK=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
KEEPER=0x70997970C51812dc3A010C7d01b50e0d17dc79C8
KEEPER_PK=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d
USER=0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC   # Anvil test account #2 (unlocked on the local node)

# Real Elysium addresses (they exist on the fork too). Source: Elysium + Uniswap docs, same as js/config.js.
WHYPE=0xba876237b0f021a6c6d852d6c26e107997cc5e81
USDC=0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65
V3_FACTORY=0x1707327f626496a7b5b3872e7e4d2879df7d7a9f

say() { printf '\n\033[1m%s\033[0m\n' "$1"; }
num() { awk '{print $1}'; }   # cast prints "123 [1.23e2]": keep the plain number

say "1/6  Checking the local Elysium copy…"
CHAIN=$(cast chain-id --rpc-url $RPC 2>/dev/null || true)
if [ -z "$CHAIN" ]; then echo "Can't reach $RPC. Start it first in another tab:  anvil --fork-url https://rpc.elysium.kinetiq.xyz"; exit 1; fi
if [ "$CHAIN" != "99901" ]; then echo "The node at $RPC is chain $CHAIN, not an Elysium fork (99901). Stop it and start: anvil --fork-url https://rpc.elysium.kinetiq.xyz"; exit 1; fi
echo "OK — chain $CHAIN at block $(cast block-number --rpc-url $RPC)"

deploy() {  # deploy <path:Contract> <constructor args…>
  local c=$1; shift
  forge create --root "$ROOT/contracts" --rpc-url $RPC --private-key $DEPLOYER_PK --broadcast "$c" --constructor-args "$@" | awk '/Deployed to:/{print $3}'
}
send() { cast send --rpc-url $RPC "$@" >/dev/null; }

say "2/6  Deploying the oracle (KeeperDepthSource)…"
SOURCE=$(deploy src/KeeperDepthSource.sol:KeeperDepthSource $DEPLOYER 300 2000)
send --private-key $DEPLOYER_PK $SOURCE "setKeeper(address,bool)" $KEEPER true
echo "Oracle: $SOURCE  (keeper $KEEPER)"

say "3/6  Deploying the risk engine and setting HYPE parameters…"
ENGINE=$(deploy src/IsobathRiskEngine.sol:IsobathRiskEngine $DEPLOYER $SOURCE)
MARKET_ID=$(cast keccak HYPE)
# bonus 5%, horizon 30 min, z 2.33, kappa 25%, 4 refills/h, 4 unwind hours, max LTV 80%, permanent 50%, max 64 chunks
send --private-key $DEPLOYER_PK $ENGINE "setParams(bytes32,(uint16,uint16,uint16,uint16,uint16,uint16,uint16,uint16,uint32))" $MARKET_ID "(500,30,233,2500,4,4,8000,5000,64)"
echo "Risk engine: $ENGINE"

say "4/6  Deploying a test USDC and the HYPE market (WHYPE collateral, USDC debt)…"
# The copy can't hand out the real USDC, so the rehearsal uses its own 6-decimal test token (TestToken from the test suite).
USDC=$(deploy test/Isobath.t.sol:TestToken 6)
echo "Test USDC: $USDC"
MARKET=$(deploy src/IsobathMarket.sol:IsobathMarket $WHYPE $USDC $ENGINE $MARKET_ID $DEPLOYER 1000000000000 1000000000000)
send --private-key $DEPLOYER_PK $MARKET "setAllowed(address,bool)" $USER true
echo "Market: $MARKET"

say "5/6  Handing out TEST funds…"
# WHYPE: wrap 200 of the test account's HYPE.
send --unlocked --from $USER --value 200ether $WHYPE "deposit()"
echo "Test account: $(cast call --rpc-url $RPC $WHYPE 'balanceOf(address)(uint256)' $USER | num | awk '{printf "%.2f", $1/1e18}') WHYPE"
HALF=100000000000   # 100,000 test USDC each
send --private-key $DEPLOYER_PK $USDC "mint(address,uint256)" $DEPLOYER $HALF
send --private-key $DEPLOYER_PK $USDC "mint(address,uint256)" $USER $HALF
# The deployer acts as the first lender so there is USDC to borrow.
send --private-key $DEPLOYER_PK $USDC "approve(address,uint256)" $MARKET $HALF
send --private-key $DEPLOYER_PK $MARKET "supply(uint256)" $HALF
echo "Lenders supplied $((HALF/1000000)) test USDC to the market; the test account holds $((HALF/1000000)) test USDC"

say "6/6  Connecting the site to the local copy…"
cat > "$ROOT/rehearsal.js" <<EOF
// Written by rehearsal/deploy.sh — delete this file (or run rehearsal/stop.sh) to switch the site back to the real chain.
window.ISOBATH_REHEARSAL = {
  rpc: '$RPC', usdc: '$USDC', source: '$SOURCE', engine: '$ENGINE', market: '$MARKET', marketId: '$MARKET_ID',
  keeper: '$KEEPER', keeperKey: '$KEEPER_PK', user: '$USER'
};
EOF
echo "Done. Open (or reload) isobath/index.html in Chrome. Keep the anvil tab open while you test."
