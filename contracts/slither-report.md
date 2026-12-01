**THIS CHECKLIST IS NOT COMPLETE**. Use `--show-ignored-findings` to show all the results.
Summary
 - [divide-before-multiply](#divide-before-multiply) (4 results) (Medium)
 - [incorrect-equality](#incorrect-equality) (3 results) (Medium)
 - [uninitialized-local](#uninitialized-local) (4 results) (Medium)
 - [unused-return](#unused-return) (3 results) (Medium)
 - [events-access](#events-access) (1 results) (Low)
 - [events-maths](#events-maths) (1 results) (Low)
 - [missing-zero-check](#missing-zero-check) (5 results) (Low)
 - [timestamp](#timestamp) (11 results) (Low)
 - [low-level-calls](#low-level-calls) (1 results) (Informational)
 - [naming-convention](#naming-convention) (2 results) (Informational)
 - [unindexed-event-address](#unindexed-event-address) (3 results) (Informational)
 - [immutable-states](#immutable-states) (1 results) (Optimization)
## divide-before-multiply
Impact: Medium
Confidence: Medium
 - [ ] ID-0
[IsobathMarket.borrowRatePerYearE18()](src/IsobathMarket.sol#L79-L83) performs a multiplication on the result of a division:
	- [u = totalDebt * 1e18 / ta](src/IsobathMarket.sol#L80)
	- [0.02e18 + 0.08e18 * u / kink](src/IsobathMarket.sol#L82)

src/IsobathMarket.sol#L79-L83


 - [ ] ID-1
[IsobathMarket._accrue()](src/IsobathMarket.sol#L84-L88) performs a multiplication on the result of a division:
	- [growth = borrowRatePerYearE18() * dt / 31536000](src/IsobathMarket.sol#L86)
	- [totalDebt += totalDebt * growth / 1e18](src/IsobathMarket.sol#L87)

src/IsobathMarket.sol#L84-L88


 - [ ] ID-2
[IsobathMarket._accrue()](src/IsobathMarket.sol#L84-L88) performs a multiplication on the result of a division:
	- [growth = borrowRatePerYearE18() * dt / 31536000](src/IsobathMarket.sol#L86)
	- [debtIndex += debtIndex * growth / 1e18](src/IsobathMarket.sol#L87)

src/IsobathMarket.sol#L84-L88


 - [ ] ID-3
[IsobathRiskEngine.caps(bytes32)](src/IsobathRiskEngine.sol#L88-L94) performs a multiplication on the result of a division:
	- [chunkUsd = depthAt(r,p.bonusBps / 2) * p.kappaBps / 10_000](src/IsobathRiskEngine.sol#L91)
	- [hourlyCapacityUsd = chunkUsd * p.refillsPerHour](src/IsobathRiskEngine.sol#L92)

src/IsobathRiskEngine.sol#L88-L94


## incorrect-equality
Impact: Medium
Confidence: High
 - [ ] ID-4
[IsobathMarket.healthBps(address)](src/IsobathMarket.sol#L139-L143) uses a dangerous strict equality:
	- [d == 0](src/IsobathMarket.sol#L140)

src/IsobathMarket.sol#L139-L143


 - [ ] ID-5
[IsobathMarket.liquidate(address,uint256)](src/IsobathMarket.sol#L144-L163) uses a dangerous strict equality:
	- [coll == seize && debtOf[who] > 0](src/IsobathMarket.sol#L161)

src/IsobathMarket.sol#L144-L163


 - [ ] ID-6
[IsobathMarket._accrue()](src/IsobathMarket.sol#L84-L88) uses a dangerous strict equality:
	- [dt == 0](src/IsobathMarket.sol#L85)

src/IsobathMarket.sol#L84-L88


## uninitialized-local
Impact: Medium
Confidence: Medium
 - [ ] ID-7
[IsobathRiskEngine.impactBps(DepthReport,uint256).prevB](src/IsobathRiskEngine.sol#L55) is a local variable never initialized

src/IsobathRiskEngine.sol#L55


 - [ ] ID-8
[IsobathRiskEngine.depthAt(DepthReport,uint256).prevD](src/IsobathRiskEngine.sol#L43) is a local variable never initialized

src/IsobathRiskEngine.sol#L43


 - [ ] ID-9
[IsobathRiskEngine.depthAt(DepthReport,uint256).prevB](src/IsobathRiskEngine.sol#L43) is a local variable never initialized

src/IsobathRiskEngine.sol#L43


 - [ ] ID-10
[IsobathRiskEngine.impactBps(DepthReport,uint256).prevD](src/IsobathRiskEngine.sol#L55) is a local variable never initialized

src/IsobathRiskEngine.sol#L55


## unused-return
Impact: Medium
Confidence: Medium
 - [ ] ID-11
[IsobathMarket.deposit(uint256)](src/IsobathMarket.sol#L109-L115) ignores return value by [(cap,None,None) = engine.caps(marketId)](src/IsobathMarket.sol#L111)

src/IsobathMarket.sol#L109-L115


 - [ ] ID-12
[IsobathMarket.borrow(uint256)](src/IsobathMarket.sol#L116-L125) ignores return value by [(cap,None,None) = engine.caps(marketId)](src/IsobathMarket.sol#L121)

src/IsobathMarket.sol#L116-L125


 - [ ] ID-13
[IsobathMarket.liquidate(address,uint256)](src/IsobathMarket.sol#L144-L163) ignores return value by [(bonusBps,None,None,None,None,None,None,None,None) = engine.params(marketId)](src/IsobathMarket.sol#L148)

src/IsobathMarket.sol#L144-L163


## events-access
Impact: Low
Confidence: Medium
 - [ ] ID-14
[KeeperDepthSource.setGovernance(address)](src/KeeperDepthSource.sol#L37) should emit an event for: 
	- [governance = g](src/KeeperDepthSource.sol#L37) 

src/KeeperDepthSource.sol#L37


## events-maths
Impact: Low
Confidence: Medium
 - [ ] ID-15
[KeeperDepthSource.setParams(uint64,uint32)](src/KeeperDepthSource.sol#L36) should emit an event for: 
	- [maxAge = maxAge_](src/KeeperDepthSource.sol#L36) 
	- [maxPriceJumpBps = maxJump_](src/KeeperDepthSource.sol#L36) 

src/KeeperDepthSource.sol#L36


## missing-zero-check
Impact: Low
Confidence: Medium
 - [ ] ID-16
[IsobathRiskEngine.constructor(address,IDepthSource).governance_](src/IsobathRiskEngine.sol#L33) lacks a zero-check on :
		- [governance = governance_](src/IsobathRiskEngine.sol#L33)

src/IsobathRiskEngine.sol#L33


 - [ ] ID-17
[KeeperDepthSource.setGovernance(address).g](src/KeeperDepthSource.sol#L37) lacks a zero-check on :
		- [governance = g](src/KeeperDepthSource.sol#L37)

src/KeeperDepthSource.sol#L37


 - [ ] ID-18
[IsobathMarket.constructor(IERC20,IERC20,IsobathRiskEngine,bytes32,address,uint256,uint256).owner_](src/IsobathMarket.sol#L59) lacks a zero-check on :
		- [owner = owner_](src/IsobathMarket.sol#L62)

src/IsobathMarket.sol#L59


 - [ ] ID-19
[PrecompileDepthSource.constructor(address).precompile_](src/PrecompileDepthSource.sol#L18) lacks a zero-check on :
		- [precompile = precompile_](src/PrecompileDepthSource.sol#L18)

src/PrecompileDepthSource.sol#L18


 - [ ] ID-20
[KeeperDepthSource.constructor(address,uint64,uint32).governance_](src/KeeperDepthSource.sol#L27) lacks a zero-check on :
		- [governance = governance_](src/KeeperDepthSource.sol#L28)

src/KeeperDepthSource.sol#L27


## timestamp
Impact: Low
Confidence: Medium
 - [ ] ID-21
[IsobathMarket.liquidate(address,uint256)](src/IsobathMarket.sol#L144-L163) uses timestamp for comparisons
	Dangerous comparisons:
	- [healthBps(who) >= 10_000](src/IsobathMarket.sol#L146)
	- [repayAmt > q.chunkUsd && q.chunkUsd > 0](src/IsobathMarket.sol#L150)
	- [repayAmt > maxRepay](src/IsobathMarket.sol#L151)
	- [seize > coll](src/IsobathMarket.sol#L156)
	- [coll == seize && debtOf[who] > 0](src/IsobathMarket.sol#L161)

src/IsobathMarket.sol#L144-L163


 - [ ] ID-22
[IsobathMarket.withdrawCollateral(uint256)](src/IsobathMarket.sol#L131-L136) uses timestamp for comparisons
	Dangerous comparisons:
	- [debtOf[msg.sender] > 0](src/IsobathMarket.sol#L134)
	- [debtOf[msg.sender] * 10_000 > v * engine.quote(marketId,v).ltvBps](src/IsobathMarket.sol#L134)

src/IsobathMarket.sol#L131-L136


 - [ ] ID-23
[IsobathMarket.repay(uint256)](src/IsobathMarket.sol#L126-L130) uses timestamp for comparisons
	Dangerous comparisons:
	- [amount > debtOf[msg.sender]](src/IsobathMarket.sol#L128)

src/IsobathMarket.sol#L126-L130


 - [ ] ID-24
[KeeperDepthSource.post(bytes32,DepthReport,uint8,bytes32,bytes32)](src/KeeperDepthSource.sol#L45-L61) uses timestamp for comparisons
	Dangerous comparisons:
	- [r.timestamp + maxAge < block.timestamp || r.timestamp > block.timestamp + 5](src/KeeperDepthSource.sol#L49)

src/KeeperDepthSource.sol#L45-L61


 - [ ] ID-25
[IsobathMarket._reduceDebt(uint256)](src/IsobathMarket.sol#L90) uses timestamp for comparisons
	Dangerous comparisons:
	- [x > totalDebt](src/IsobathMarket.sol#L90)

src/IsobathMarket.sol#L90


 - [ ] ID-26
[IsobathMarket.deposit(uint256)](src/IsobathMarket.sol#L109-L115) uses timestamp for comparisons
	Dangerous comparisons:
	- [after_ > cap || after_ > collateralCapUsd](src/IsobathMarket.sol#L113)

src/IsobathMarket.sol#L109-L115


 - [ ] ID-27
[IsobathMarket.borrow(uint256)](src/IsobathMarket.sol#L116-L125) uses timestamp for comparisons
	Dangerous comparisons:
	- [(debtOf[msg.sender] + amount) * 10_000 > v * q.ltvBps](src/IsobathMarket.sol#L120)
	- [(totalDebt + amount) * 10_000 > cap * q.ltvBps](src/IsobathMarket.sol#L122)

src/IsobathMarket.sol#L116-L125


 - [ ] ID-28
[IsobathMarket._accrue()](src/IsobathMarket.sol#L84-L88) uses timestamp for comparisons
	Dangerous comparisons:
	- [dt == 0](src/IsobathMarket.sol#L85)

src/IsobathMarket.sol#L84-L88


 - [ ] ID-29
[KeeperDepthSource.latest(bytes32)](src/KeeperDepthSource.sol#L63-L67) uses timestamp for comparisons
	Dangerous comparisons:
	- [r.timestamp + maxAge < block.timestamp](src/KeeperDepthSource.sol#L66)

src/KeeperDepthSource.sol#L63-L67


 - [ ] ID-30
[IsobathMarket._syncDebt(address)](src/IsobathMarket.sol#L91) uses timestamp for comparisons
	Dangerous comparisons:
	- [at != 0 && at != debtIndex](src/IsobathMarket.sol#L91)

src/IsobathMarket.sol#L91


 - [ ] ID-31
[IsobathMarket.healthBps(address)](src/IsobathMarket.sol#L139-L143) uses timestamp for comparisons
	Dangerous comparisons:
	- [d == 0](src/IsobathMarket.sol#L140)

src/IsobathMarket.sol#L139-L143


## low-level-calls
Impact: Informational
Confidence: High
 - [ ] ID-32
Low level call in [IsobathMarket._cash()](src/IsobathMarket.sol#L78):
	- [(ok,d) = address(usdc).staticcall(abi.encodeWithSignature(balanceOf(address),address(this)))](src/IsobathMarket.sol#L78)

src/IsobathMarket.sol#L78


## naming-convention
Impact: Informational
Confidence: High
 - [ ] ID-33
Variable [IsobathRiskEngine.BANDS](src/IsobathRiskEngine.sol#L24) is not in mixedCase

src/IsobathRiskEngine.sol#L24


 - [ ] ID-34
Variable [KeeperDepthSource.DOMAIN_SEPARATOR](src/KeeperDepthSource.sol#L14) is not in mixedCase

src/KeeperDepthSource.sol#L14


## unindexed-event-address
Impact: Informational
Confidence: High
 - [ ] ID-35
Event [IsobathMarket.OwnerSet(address)](src/IsobathMarket.sol#L55) has address parameters but no indexed parameters

src/IsobathMarket.sol#L55


 - [ ] ID-36
Event [KeeperDepthSource.KeeperSet(address,bool)](src/KeeperDepthSource.sol#L23) has address parameters but no indexed parameters

src/KeeperDepthSource.sol#L23


 - [ ] ID-37
Event [IsobathRiskEngine.SourceSet(address)](src/IsobathRiskEngine.sol#L30) has address parameters but no indexed parameters

src/IsobathRiskEngine.sol#L30


## immutable-states
Impact: Optimization
Confidence: High
 - [ ] ID-38
[IsobathRiskEngine.governance](src/IsobathRiskEngine.sol#L25) should be immutable 

src/IsobathRiskEngine.sol#L25


