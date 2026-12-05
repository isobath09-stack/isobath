#!/bin/bash
# Isobath — deploy the depth ORACLE (KeeperDepthSource) on the REAL Elysium chain. Real HYPE is spent on gas (cents).
# Uses the Foundry keystore "isobath-gov" (the governance wallet, imported with: cast wallet import isobath-gov --interactive).
# The live keeper is the server process keeper/run.mjs (Railway). The browser keeper is retired since 3 Dec 2026.
# It also creates a separate, tiny KEEPER wallet that only ever holds a little HYPE for gas, and funds it.
# Run from the isobath folder:  bash mainnet/deploy-oracle.sh
set -euo pipefail
export PATH="$PATH:$HOME/.foundry/bin"
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
RPC=https://rpc.elysium.kinetiq.xyz
EXPLORER=https://elysium.kinetiq.xyz/explorer
KEEPER_FUNDING=0.02ether            # ~ $1.30 of HYPE: hundreds of reports at Elysium gas prices
MAX_AGE=900                          # a report stays valid 15 min (keeper heartbeat is 5 min), as on the live oracle
MAX_JUMP_BPS=2000                    # reject a single step of more than 20% (circuit breaker)

say() { printf '\n\033[1m%s\033[0m\n' "$1"; }

if [ -f "$ROOT/oracle.mainnet.js" ]; then
  echo "An oracle is already deployed (see oracle.mainnet.js). Delete that file only if you really want a NEW one."; exit 1
fi

say "1/5  Checking Elysium and your wallet…"
CHAIN=$(cast chain-id --rpc-url $RPC)
[ "$CHAIN" = "99901" ] || { echo "Unexpected chain id $CHAIN"; exit 1; }
printf "Password of the 'isobath-gov' wallet (the one you chose in Foundry): "; read -rs PW; echo
GOV=$(cast wallet address --account isobath-gov --password "$PW")
BAL=$(cast balance --rpc-url $RPC --ether $GOV)
echo "Wallet $GOV has $BAL HYPE on Elysium"

say "2/5  Creating the keeper wallet (gas-only, kept on this Mac)…"
KEEPER_PK=0x$(openssl rand -hex 32)
KEEPER=$(cast wallet address --private-key $KEEPER_PK)
umask 077
cat > "$ROOT/keeper.local.js" <<EOF
// SECRET — the keeper's private key. It only ever holds a little HYPE for gas. Never share or publish this file.
window.ISOBATH_KEEPER = { address: '$KEEPER', key: '$KEEPER_PK' };
EOF
umask 022
echo "Keeper: $KEEPER  (key saved in keeper.local.js)"

say "3/5  Deploying the oracle (KeeperDepthSource)…"
SOURCE=$(forge create --root "$ROOT/contracts" --rpc-url $RPC --account isobath-gov --password "$PW" --broadcast \
  src/KeeperDepthSource.sol:KeeperDepthSource --constructor-args $GOV $MAX_AGE $MAX_JUMP_BPS | awk '/Deployed to:/{print $3}')
[ -n "$SOURCE" ] || { echo "Deployment failed — send a screenshot."; exit 1; }
echo "Oracle: $SOURCE"

say "4/5  Authorising the keeper and sending it gas…"
cast send --rpc-url $RPC --account isobath-gov --password "$PW" $SOURCE "setKeeper(address,bool)" $KEEPER true >/dev/null
cast send --rpc-url $RPC --account isobath-gov --password "$PW" --value $KEEPER_FUNDING $KEEPER >/dev/null
echo "Keeper authorised and funded with $KEEPER_FUNDING"

say "5/5  Connecting the site…"
cat > "$ROOT/oracle.mainnet.js" <<EOF
// Written by mainnet/deploy-oracle.sh — public addresses of the live Isobath oracle on Elysium.
window.ISOBATH_ORACLE = { chainId: 99901, rpc: '$RPC', source: '$SOURCE', marketId: '$(cast keccak HYPE)', governance: '$GOV', keeper: '$KEEPER' };
EOF
rm -f "$ROOT/rehearsal.js"
echo "Done. Oracle: $EXPLORER/address/$SOURCE"
echo "Next: run the server keeper (keeper/run.mjs) with this oracle address and the key in keeper.local.js."
echo "Do NOT upload keeper.local.js anywhere. Never run the keeper in a browser tab."
