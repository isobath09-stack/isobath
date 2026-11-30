#!/bin/bash
# Isobath GUARDED BETA on the REAL Elysium chain: deploys the risk engine and one HYPE market (WHYPE collateral, USDC debt)
# that only the owner's wallet may use, with hard caps: 50 USDC supplied and $100 of collateral in total.
# Uses the Foundry keystore "isobath-gov" (the NEW Rabby wallet that governs the oracle). Real HYPE is spent on gas (cents).
# Run from the isobath folder:  bash mainnet/deploy-market.sh
set -euo pipefail
export PATH="$PATH:$HOME/.foundry/bin"
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
RPC=https://rpc.elysium.kinetiq.xyz
EXPLORER=https://elysium.kinetiq.xyz/explorer
ORACLE=0x6fa690FAff6901CD047BACA961ccf81423a0895f
WHYPE=0xba876237b0f021a6c6d852d6c26e107997cc5e81
USDC=0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65
SUPPLY_CAP=50000000          # 50 USDC (6 decimals)
COLLATERAL_CAP=100000000     # $100 of collateral value (USDC 6 decimals)

say() { printf '\n\033[1m%s\033[0m\n' "$1"; }
if [ -f "$ROOT/market.mainnet.txt" ]; then echo "A market is already deployed (see market.mainnet.txt)."; exit 1; fi

say "1/4  Checking Elysium, the oracle and your wallet…"
[ "$(cast chain-id --rpc-url $RPC)" = "99901" ] || { echo "Not Elysium"; exit 1; }
printf "Password of the 'isobath-gov' wallet: "; read -rs PW; echo
GOV=$(cast wallet address --account isobath-gov --password "$PW")
ORACLE_GOV=$(cast call --rpc-url $RPC $ORACLE "governance()(address)")
echo "Wallet $GOV · $(cast balance --rpc-url $RPC --ether $GOV) HYPE"
[ "$(echo $GOV | tr A-F a-f)" = "$(echo $ORACLE_GOV | tr A-F a-f)" ] || { echo "This wallet is not the oracle's governance ($ORACLE_GOV). Import the right one."; exit 1; }
cast call --rpc-url $RPC $ORACLE "latest(bytes32)" $(cast keccak HYPE) >/dev/null || { echo "The oracle has no fresh HYPE report. Check the keeper on Railway first."; exit 1; }
echo "Oracle fresh ✓"

say "2/4  Deploying the risk engine…"
ENGINE=$(forge create --root "$ROOT/contracts" --rpc-url $RPC --account isobath-gov --password "$PW" --broadcast \
  src/IsobathRiskEngine.sol:IsobathRiskEngine --constructor-args $GOV $ORACLE | awk '/Deployed to:/{print $3}')
[ -n "$ENGINE" ] || { echo "Engine deployment failed — send a screenshot."; exit 1; }
# bonus 5%, horizon 30 min, z 2.33, kappa 25%, 4 refills/h, 4 unwind hours, max LTV 80%, permanent 50%, max 64 chunks
cast send --rpc-url $RPC --account isobath-gov --password "$PW" $ENGINE \
  "setParams(bytes32,(uint16,uint16,uint16,uint16,uint16,uint16,uint16,uint16,uint32))" $(cast keccak HYPE) "(500,30,233,2500,4,4,8000,5000,64)" >/dev/null
echo "Risk engine: $ENGINE"

say "3/4  Deploying the HYPE market (guarded: only $GOV, caps 50 USDC / \$100 collateral)…"
MARKET=$(forge create --root "$ROOT/contracts" --rpc-url $RPC --account isobath-gov --password "$PW" --broadcast \
  src/IsobathMarket.sol:IsobathMarket --constructor-args $WHYPE $USDC $ENGINE $(cast keccak HYPE) $GOV $SUPPLY_CAP $COLLATERAL_CAP | awk '/Deployed to:/{print $3}')
[ -n "$MARKET" ] || { echo "Market deployment failed — send a screenshot."; exit 1; }
echo "Market: $MARKET"

say "4/4  Verifying the source on the explorer…"
forge verify-contract --root "$ROOT/contracts" $ENGINE src/IsobathRiskEngine.sol:IsobathRiskEngine --chain 99901 --verifier blockscout \
  --verifier-url https://elysium.kinetiq.xyz/api/ --constructor-args $(cast abi-encode "constructor(address,address)" $GOV $ORACLE) --watch || true
forge verify-contract --root "$ROOT/contracts" $MARKET src/IsobathMarket.sol:IsobathMarket --chain 99901 --verifier blockscout \
  --verifier-url https://elysium.kinetiq.xyz/api/ --constructor-args $(cast abi-encode "constructor(address,address,address,bytes32,address,uint256,uint256)" $WHYPE $USDC $ENGINE $(cast keccak HYPE) $GOV $SUPPLY_CAP $COLLATERAL_CAP) --watch || true

printf "engine=%s\nmarket=%s\nowner=%s\n" "$ENGINE" "$MARKET" "$GOV" > "$ROOT/market.mainnet.txt"
echo
echo "Done. Engine $ENGINE · Market $MARKET"
echo "Send these two addresses to Claude to switch the site's lending desk on."
