// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IERC20Min {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

/// @title TokenLock — holds tokens until a fixed date, then releases them to one fixed beneficiary.
/// @notice No owner, no admin, no way to change the date or the beneficiary, no early withdrawal.
///         Anyone can call release() after `releaseTime`; the tokens can only ever go to `beneficiary`.
contract TokenLock {
    IERC20Min public immutable token;
    address public immutable beneficiary;
    uint256 public immutable releaseTime;

    event Released(uint256 amount);
    error TooEarly(); error Nothing(); error TransferFailed();

    constructor(IERC20Min token_, address beneficiary_, uint256 releaseTime_) {
        require(beneficiary_ != address(0) && releaseTime_ > block.timestamp);
        token = token_; beneficiary = beneficiary_; releaseTime = releaseTime_;
    }

    function locked() external view returns (uint256) { return token.balanceOf(address(this)); }

    function release() external {
        if (block.timestamp < releaseTime) revert TooEarly();
        uint256 amount = token.balanceOf(address(this));
        if (amount == 0) revert Nothing();
        emit Released(amount);
        if (!token.transfer(beneficiary, amount)) revert TransferFailed();
    }
}
