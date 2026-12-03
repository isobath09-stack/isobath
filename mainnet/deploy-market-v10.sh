#!/bin/bash
# Isobath HYPE market v10 (v9 + bug-bounty reports of 3 Dec: tapered underwater bonus with an exact solvency check, NoDepth only on the solvent branch, borrow checks the rounded debt, oversized positions can shrink safely).
# Reuses the v2 risk engine and the oracle (unchanged). Steps:
#   1. checks (Elysium, wallet = owner, oracle fresh, all tests pass)
#   2. closes the v9 market to new money (repay / withdraw stay open for everyone)
#   3. withdraws the founder's USDC supply from v9 back to the wallet
#   4. deploys market v10 and opens it to everyone with the same caps (10,000 USDC / $15,000 collateral)
#   5. verifies the source on the explorer
# Uses the Foundry keystore "isobath-gov". Real HYPE is spent on gas (cents).
# Run from the isobath folder:  bash mainnet/deploy-market-v10.sh
set -euo pipefail
export PATH="$PATH:$HOME/.foundry/bin"
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
RPC=https://rpc.elysium.kinetiq.xyz
ORACLE=0x6fa690FAff6901CD047BACA961ccf81423a0895f
ENGINE=0x2d1a3d19e5C2274492d4E3923A76ECdeb30aF2FC
OLD_MARKET=0xB9A2b9B7553619583824724459683DBe7A0F3058
WHYPE=0xba876237b0f021a6c6d852d6c26e107997cc5e81
USDC=0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65
SUPPLY_CAP=10000000000     # 10,000 USDC in total (6 decimals)
COLLATERAL_CAP=15000000000 # $15,000 of collateral value in total
MID=$(cast keccak HYPE)

say() { printf '\n\033[1m%s\033[0m\n' "$1"; }
num() { awk '{print $1}'; }
if [ -f "$ROOT/market.v10.mainnet.txt" ]; then echo "Market v10 is already deployed (see market.v10.mainnet.txt)."; exit 1; fi

say "1/5  Checks…"
[ "$(cast chain-id --rpc-url $RPC)" = "99901" ] || { echo "Not Elysium"; exit 1; }
printf "Password of the 'isobath-gov' wallet: "; read -rs PW; echo
GOV=$(cast wallet address --account isobath-gov --password "$PW")
OWNER=$(cast call --rpc-url $RPC $OLD_MARKET "owner()(address)")
[ "$(echo $GOV | tr A-F a-f)" = "$(echo $OWNER | tr A-F a-f)" ] || { echo "This wallet ($GOV) is not the v9 market owner ($OWNER)."; exit 1; }
echo "Wallet $GOV · $(cast balance --rpc-url $RPC --ether $GOV) HYPE"
cast call --rpc-url $RPC $ORACLE "latest(bytes32)" $MID >/dev/null || { echo "The oracle has no fresh HYPE report. Check the keeper on Railway first."; exit 1; }
echo "Oracle fresh ✓"
grep -q "_underwaterRepay" "$ROOT/contracts/src/IsobathMarket.sol" || { echo "contracts/src/IsobathMarket.sol is the OLD version (no v10 fixes). Copy the new contracts folder in first."; exit 1; }
(cd "$ROOT/contracts" && forge test) > /tmp/isobath-tests.log 2>&1 || { tail -40 /tmp/isobath-tests.log; echo; echo "Tests failed: nothing was done. Send Claude a screenshot of the lines above."; exit 1; }
echo "All tests ✓"

T_SH=$(cast call --rpc-url $RPC $OLD_MARKET "totalShares()(uint256)" | num)
T_DEBT=$(cast call --rpc-url $RPC $OLD_MARKET "totalDebt()(uint256)" | num)
T_COLL=$(cast call --rpc-url $RPC $OLD_MARKET "totalCollateral()(uint256)" | num)
MY_SH=$(cast call --rpc-url $RPC $OLD_MARKET "shares(address)(uint256)" $GOV | num)
echo
echo "v9 market now:  open loans (debt) $T_DEBT · collateral $T_COLL · all supply shares $T_SH · your shares $MY_SH"
if [ "$T_DEBT" != "0" ] || [ "$T_COLL" != "0" ] || [ "$T_SH" != "$MY_SH" ]; then
  echo
  echo "⚠  Someone else still has money or a loan in v9. They will still be able to repay and withdraw there,"
  echo "   but tell Claude before continuing so the site keeps a withdraw page for v9."
fi
echo
printf "Type YES to close v9 to new money, withdraw your supply and deploy v10: "; read -r OK
[ "$OK" = "YES" ] || { echo "Stopped. Nothing was changed."; exit 1; }

say "2/5  Closing v9 to new money (repay and withdraw stay open)…"
cast send --rpc-url $RPC --account isobath-gov --password "$PW" $OLD_MARKET "setGuard(bool,uint256,uint256)" false 0 0 >/dev/null
echo "v9 open: $(cast call --rpc-url $RPC $OLD_MARKET 'open()(bool)')"

say "3/5  Withdrawing your USDC supply from v9…"
if [ "$MY_SH" != "0" ]; then
  B0=$(cast call --rpc-url $RPC $USDC "balanceOf(address)(uint256)" $GOV | num)
  cast send --rpc-url $RPC --account isobath-gov --password "$PW" $OLD_MARKET "withdraw(uint256)" $MY_SH >/dev/null
  B1=$(cast call --rpc-url $RPC $USDC "balanceOf(address)(uint256)" $GOV | num)
  echo "Back in your wallet: $(awk "BEGIN{printf \"%.6f\", ($B1-$B0)/1e6}") USDC"
else
  echo "No supply in v9 — skipped."
fi

say "4/5  Deploying market v10 (same engine and oracle)…"
MARKET=$(forge create --root "$ROOT/contracts" --rpc-url $RPC --account isobath-gov --password "$PW" --broadcast \
  src/IsobathMarket.sol:IsobathMarket --constructor-args $WHYPE $USDC $ENGINE $MID $GOV $SUPPLY_CAP $COLLATERAL_CAP | awk '/Deployed to:/{print $3}')
[ -n "$MARKET" ] || { echo "Market deployment failed — send a screenshot."; exit 1; }
printf "engine=%s\nmarket=%s\nowner=%s\n" "$ENGINE" "$MARKET" "$GOV" > "$ROOT/market.v10.mainnet.txt"
cast send --rpc-url $RPC --account isobath-gov --password "$PW" $MARKET "setGuard(bool,uint256,uint256)" true $SUPPLY_CAP $COLLATERAL_CAP >/dev/null
echo "Market v10: $MARKET · open $(cast call --rpc-url $RPC $MARKET 'open()(bool)') · caps 10,000 USDC / \$15,000"

say "5/5  Verifying the source on the explorer…"
forge verify-contract --root "$ROOT/contracts" $MARKET src/IsobathMarket.sol:IsobathMarket --chain 99901 --verifier blockscout \
  --verifier-url https://elysium.kinetiq.xyz/api/ --constructor-args $(cast abi-encode "constructor(address,address,address,bytes32,address,uint256,uint256)" $WHYPE $USDC $ENGINE $MID $GOV $SUPPLY_CAP $COLLATERAL_CAP) --watch || true

echo
echo "Done (v10). Market $MARKET"
echo "Send this address to Claude to switch the site to v10. Then supply your USDC again on the site."
echo "Emergency close of v10:"
echo "cast send --rpc-url $RPC --account isobath-gov $MARKET 'setGuard(bool,uint256,uint256)' false 0 0"
