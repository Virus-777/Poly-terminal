## Main Auto Trading Strategy
This is the main strategy for auto trading.

### If the current BTC price is higher than the target price by more than $100
Immediately buy the "UP" share.

### If the current BTC price is lower than the target price by more than $100
Immediately buy the "DOWN" share.

### While the remaining time is over 30 seconds

If the share price is over 85 cents, do not buy any shares.

#### If the current BTC price is above the target price
When the monitor detects a change that the BTC price rises by over $1.5 than 2 seconds before, immediately buy the "UP" share.

- After buying the "UP" share, when the monitor detects a change that the BTC price falls by over $1.5 than 2 seconds before and the "UP" sell price is higher than the bought "UP" share price, immediately sell the "UP" share.

- After buying the "UP" share, when the "UP" sell price is higher than the bought "UP" share price more than 5 cents, immediately sell the "UP" share.


#### If the current BTC price is below the target price
When the monitor detects a change that the BTC price falls by over $1.5 than 2 seconds before, immediately buy the "DOWN" share.

- After buying "DOWN" shares, when the monitor detects a change that the BTC price rises by over $1.5 than 2 seconds before and the "DOWN" sell price is higher than the bought "DOWN" share price, immediately sell the "DOWN" share.

- After buying the "DOWN" share, when the "DOWN" sell price is higher than the bought "DOWN" share price more than 5 cents, immediately sell the "DOWN" share.


### At the last 10 seconds before closing the window
If the share price is over 93 cents, immediately buy the share.

### Exceptions
If the order fails due to any error, immediately try again.
