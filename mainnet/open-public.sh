#!/bin/bash
# Isobath PUBLIC LAUNCH: opens the HYPE market v2 to every wallet, with low launch caps.
# Uses the Foundry keystore "isobath-gov" (the market owner). Costs a few cents of HYPE in gas.
# Run from the isobath folder:  bash mainnet/open-public.sh
set -euo pipefail
export PATH="$PATH:$HOME/.foundry/bin"
RPC=https://rpc.elysium.kinetiq.xyz
MARKET=0x750F02eCD5caae25b4eAB9EBeE6C3EBD6d9bA97F
SUPPLY_CAP=200000000        # 200 USDC in total (6 decimals)
COLLATERAL_CAP=300000000    # $300 of collateral value in total (USDC 6 decimals)

[ "$(cast chain-id --rpc-url $RPC)" = "99901" ] || { echo "Not Elysium"; exit 1; }
printf "Password of the 'isobath-gov' wallet: "; read -rs PW; echo
ME=$(cast wallet address --account isobath-gov --password "$PW")
OWNER=$(cast call --rpc-url $RPC $MARKET "owner()(address)")
[ "$(echo $ME | tr A-F a-f)" = "$(echo $OWNER | tr A-F a-f)" ] || { echo "This wallet ($ME) is not the market owner ($OWNER)."; exit 1; }
echo "Owner ✓  Opening the market: caps 200 USDC supplied, \$300 collateral…"
cast send --rpc-url $RPC --account isobath-gov --password "$PW" $MARKET "setGuard(bool,uint256,uint256)" true $SUPPLY_CAP $COLLATERAL_CAP >/dev/null
echo
echo "open:             $(cast call --rpc-url $RPC $MARKET 'open()(bool)')"
echo "supplyCap:        $(cast call --rpc-url $RPC $MARKET 'supplyCap()(uint256)')"
echo "collateralCapUsd: $(cast call --rpc-url $RPC $MARKET 'collateralCapUsd()(uint256)')"
echo
echo "Done: the HYPE market is open to everyone. To close it again in an emergency:"
echo "cast send --rpc-url $RPC --account isobath-gov $MARKET 'setGuard(bool,uint256,uint256)' false 0 0"
