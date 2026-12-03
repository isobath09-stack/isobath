#!/bin/bash
# Isobath risk engine v4 + HYPE market v12 (bug-bounty reports of 3 Dec after v3: unfloored LT for withdrawals,
# full-size impact, rounding up, chunk net of bonus, no zero transfers, current-interest views). The oracle is unchanged. Steps:
#   1. checks (Elysium, wallet = owner, oracle fresh, all tests pass)
#   2. deploys risk engine v4 and sets the live HYPE parameters
#   3. closes the v11 market to new money (repay / withdraw stay open for everyone)
#   4. withdraws the founder's USDC supply from v11 back to the wallet
#   5. deploys market v12 on engine v4 and opens it with the same caps (10,000 USDC / $15,000 collateral)
#   6. verifies both sources on the explorer
# Uses the Foundry keystore "isobath-gov". Real HYPE is spent on gas (cents).
# Run from the isobath folder:  bash mainnet/deploy-engine-v4-market-v12.sh
set -euo pipefail
export PATH="$PATH:$HOME/.foundry/bin"
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
RPC=https://rpc.elysium.kinetiq.xyz
ORACLE=0x6fa690FAff6901CD047BACA961ccf81423a0895f
OLD_MARKET=0x2dd1E7CbCBA584014ac2db2622FFE2BbE8682542
PARAMS="(500,30,233,2500,4,4,8000,5000,64)"   # live HYPE parameters, unchanged
WHYPE=0xba876237b0f021a6c6d852d6c26e107997cc5e81
USDC=0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65
SUPPLY_CAP=10000000000     # 10,000 USDC in total (6 decimals)
COLLATERAL_CAP=15000000000 # $15,000 of collateral value in total
MID=$(cast keccak HYPE)

say() { printf '\n\033[1m%s\033[0m\n' "$1"; }
num() { awk '{print $1}'; }
if [ -f "$ROOT/market.v12.mainnet.txt" ]; then echo "Market v12 is already deployed (see market.v12.mainnet.txt)."; exit 1; fi

say "1/6  Checks…"
[ "$(cast chain-id --rpc-url $RPC)" = "99901" ] || { echo "Not Elysium"; exit 1; }
printf "Password of the 'isobath-gov' wallet: "; read -rs PW; echo
GOV=$(cast wallet address --account isobath-gov --password "$PW")
OWNER=$(cast call --rpc-url $RPC $OLD_MARKET "owner()(address)")
[ "$(echo $GOV | tr A-F a-f)" = "$(echo $OWNER | tr A-F a-f)" ] || { echo "This wallet ($GOV) is not the v11 market owner ($OWNER)."; exit 1; }
echo "Wallet $GOV · $(cast balance --rpc-url $RPC --ether $GOV) HYPE"
cast call --rpc-url $RPC $ORACLE "latest(bytes32)" $MID >/dev/null || { echo "The oracle has no fresh HYPE report. Check the keeper on Railway first."; exit 1; }
echo "Oracle fresh ✓"
grep -q "_underwaterRepay" "$ROOT/contracts/src/IsobathMarket.sol" || { echo "contracts/src/IsobathMarket.sol is not a v10+ market. Copy the contracts folder in first."; exit 1; }
grep -q "rawLtBps" "$ROOT/contracts/src/IsobathRiskEngine.sol" || { echo "contracts/src/IsobathRiskEngine.sol is the OLD engine (no v4 fixes). Copy the new contracts folder in first."; exit 1; }
grep -q "totalDebtCurrent" "$ROOT/contracts/src/IsobathMarket.sol" || { echo "contracts/src/IsobathMarket.sol is the OLD market (no v12 fixes). Copy the new contracts folder in first."; exit 1; }
(cd "$ROOT/contracts" && forge test) > /tmp/isobath-tests.log 2>&1 || { tail -40 /tmp/isobath-tests.log; echo; echo "Tests failed: nothing was done. Send Claude a screenshot of the lines above."; exit 1; }
echo "All tests ✓"

T_SH=$(cast call --rpc-url $RPC $OLD_MARKET "totalShares()(uint256)" | num)
T_DEBT=$(cast call --rpc-url $RPC $OLD_MARKET "totalDebt()(uint256)" | num)
T_COLL=$(cast call --rpc-url $RPC $OLD_MARKET "totalCollateral()(uint256)" | num)
MY_SH=$(cast call --rpc-url $RPC $OLD_MARKET "shares(address)(uint256)" $GOV | num)
echo
echo "v11 market now:  open loans (debt) $T_DEBT · collateral $T_COLL · all supply shares $T_SH · your shares $MY_SH"
if [ "$T_DEBT" != "0" ] || [ "$T_COLL" != "0" ] || [ "$T_SH" != "$MY_SH" ]; then
  echo
  echo "⚠  Someone else still has money or a loan in v11. They will still be able to repay and withdraw there,"
  echo "   but tell Claude before continuing so the site keeps a withdraw page for v11."
fi
echo
printf "Type YES to deploy engine v4, close v11 to new money, withdraw your supply and deploy v12: "; read -r OK
[ "$OK" = "YES" ] || { echo "Stopped. Nothing was changed."; exit 1; }

say "2/6  Deploying risk engine v4…"
ENGINE=$(forge create --root "$ROOT/contracts" --rpc-url $RPC --account isobath-gov --password "$PW" --broadcast \
  src/IsobathRiskEngine.sol:IsobathRiskEngine --constructor-args $GOV $ORACLE | awk '/Deployed to:/{print $3}')
[ -n "$ENGINE" ] || { echo "Engine deployment failed — nothing else was changed. Send a screenshot."; exit 1; }
cast send --rpc-url $RPC --account isobath-gov --password "$PW" $ENGINE \
  "setParams(bytes32,(uint16,uint16,uint16,uint16,uint16,uint16,uint16,uint16,uint32))" $MID "$PARAMS" >/dev/null
echo "Engine v4: $ENGINE · LT floor $(cast call --rpc-url $RPC $ENGINE 'LT_FLOOR_BPS()(uint256)') bps"
cast call --rpc-url $RPC $ENGINE "quote(bytes32,uint256)" $MID 15000000000 >/dev/null || { echo "Engine v4 cannot quote — stopped before touching v11. Send a screenshot."; exit 1; }
echo "Engine v4 quotes HYPE ✓"

say "3/6  Closing v11 to new money (repay and withdraw stay open)…"
cast send --rpc-url $RPC --account isobath-gov --password "$PW" $OLD_MARKET "setGuard(bool,uint256,uint256)" false 0 0 >/dev/null
echo "v11 open: $(cast call --rpc-url $RPC $OLD_MARKET 'open()(bool)')"

say "4/6  Withdrawing your USDC supply from v11…"
if [ "$MY_SH" != "0" ]; then
  cast send --rpc-url $RPC --account isobath-gov --password "$PW" $OLD_MARKET "withdraw(uint256)" $MY_SH >/dev/null
  echo "Your shares left in v11: $(cast call --rpc-url $RPC $OLD_MARKET "shares(address)(uint256)" $GOV)"
else
  echo "No supply in v11 — skipped."
fi

say "5/6  Deploying market v12 on engine v4…"
MARKET=$(forge create --root "$ROOT/contracts" --rpc-url $RPC --account isobath-gov --password "$PW" --broadcast \
  src/IsobathMarket.sol:IsobathMarket --constructor-args $WHYPE $USDC $ENGINE $MID $GOV $SUPPLY_CAP $COLLATERAL_CAP | awk '/Deployed to:/{print $3}')
[ -n "$MARKET" ] || { echo "Market deployment failed — send a screenshot."; exit 1; }
printf "engine=%s\nmarket=%s\nowner=%s\n" "$ENGINE" "$MARKET" "$GOV" > "$ROOT/market.v12.mainnet.txt"
cast send --rpc-url $RPC --account isobath-gov --password "$PW" $MARKET "setGuard(bool,uint256,uint256)" true $SUPPLY_CAP $COLLATERAL_CAP >/dev/null
echo "Market v12: $MARKET · open $(cast call --rpc-url $RPC $MARKET 'open()(bool)') · caps 10,000 USDC / \$15,000"

say "6/6  Verifying the sources on the explorer…"
forge verify-contract --root "$ROOT/contracts" $ENGINE src/IsobathRiskEngine.sol:IsobathRiskEngine --chain 99901 --verifier blockscout \
  --verifier-url https://elysium.kinetiq.xyz/api/ --constructor-args $(cast abi-encode "constructor(address,address)" $GOV $ORACLE) --watch || true
forge verify-contract --root "$ROOT/contracts" $MARKET src/IsobathMarket.sol:IsobathMarket --chain 99901 --verifier blockscout \
  --verifier-url https://elysium.kinetiq.xyz/api/ --constructor-args $(cast abi-encode "constructor(address,address,address,bytes32,address,uint256,uint256)" $WHYPE $USDC $ENGINE $MID $GOV $SUPPLY_CAP $COLLATERAL_CAP) --watch || true

echo
echo "Done. Engine v4 $ENGINE · Market v12 $MARKET"
echo "Send this address to Claude to switch the site to v12. Then supply your USDC again on the site."
echo "Emergency close of v12:"
echo "cast send --rpc-url $RPC --account isobath-gov $MARKET 'setGuard(bool,uint256,uint256)' false 0 0"
