1. Buy shares.
1) Buy UP/DOWN at buy_main_price with the current strategy for buy_main_amount by market order.
Ex: Buy UP at 80 cents with $5.07.
buy_main_amount = $5 / buy_main_price / 100 = $5 / 80 / 100 = 6.25 (sh)
fee_main = 6.25 * 0.07 * (80 / 100) * (100 - 80) / 100 = 0.07 ($)
cost_main = 5 + 0.07 = 5.07 ($)

2) Buy opposite shares.
2-1) If the main share price is still rising after buying main shares:
Buy opposite shares (DOWN/UP) at `99 - buy_main_price - offset` for the same share amount with buy_main_amount. Use limit order
Ex: Buy DOWN at 99 - buy_main_price - offset for 6.25sh
Now let's assume the offset = 4.
buy_opposit_price = 99 - buy_main_price - offset = 99 - 80 - 4 = 15 (cents)
cost = buy_main_amount * buy_opposit_price / 100 = 6.25 * 15 / 100 = 0.9375 ($)
fee_opposite = 6.25 * 0.07 * (15 / 100) * (100 - 15) / 100 = 0.0588 ($)
cost_opposite = 0.9375 + 0.0588 = 0.9963 ($).
So, buy DOWN at 15 cents with $0.9963.

total_buy_cost = 5.07 + 0.9963 = 6.0663 ($)

2-2) If the main share price falls down rapidly after buying main shares and the opposite share is not filled:
Do not buy opposite shares.

2. Sell shares.
1) If the BTC price is still rising in the same direction after buying shares:
- Sell main shares (UP/DOWN) at `sell_main_price = buy_main_price + delta_main`.
- Sell opposite shares (DOWN/UP) at `sell_opposite_price = 100 - sell_main_price < 8 ? 10 : 100 - (buy_main_price + delta_opposite).
Ex:
- Sell UP at `sell_main_price = buy_main_price + delta_main`.
Assume delta_main = 15
sell_main_price = buy_main_price + delta_main = 80 + 15 = 95 (cents)
receive_main_usd = buy_main_amount * sell_main_price = 6.25 * 95 / 100 = 5.9375 ($)
fee_main_sell = 6.25 * 0.07 * 95 / 100 * (100-95) / 100 = 0.020781 ($)
net_main_usd = 5.9375 - 0.020781 = 5.91671875 ($)
So, sell UP at 95 cents and receive $5.91671875.

- Sell DOWN at `sell_opposite_price = 100 - sell_main_price < 8 ? 10 : 100 - (buy_main_price + delta_opposite).
Assume delta_opposite = 8
sell_opposite_price = 100 - sell_main_price < 8 ? 10 : 100 - (buy_main_price + delta_opposite = 100 - 95 < 8 ? 10 : 100 - (80 + 8) = 10 (cents).
receive_opposite_usd = buy_main_amount * sell_opposite_price = 6.25 * 10 / 100 = 0.625 ($)
fee_opposite_sell = 6.25 * 0.07 * 10 / 100 * (100 - 10) / 100 = 0.039375 ($)
net_opposite_usd = 0.625 - 0.039375 = 0.585625 ($)
So, sell DOWN at 10 cents and receive $0.585625.

total_usd = 5.91671875 + 0.585625 = 6.50234375 ($)

profit = total_usd - total_buy_cost = 6.50234375 - 6.0633 = 0.4390625 ($)

2) If the BTC price is falling down in the opposite diretion after buying shares:
2-1) If already bought both main and opp shares:
- Sell main shares at 52 cents.
- Sell opposite shares at 52 cents.
Ex:
- Sell UP at 52 cents.
sell_main_price = 52 (cents)
receive_main_usd = buy_main_amount * sell_main_price = 6.25 * 52 / 100 = 3.25 ($)
fee_main_sell = 6.25 * 0.07 * 52 / 100 * (100 - 52) / 100 = 0.1092 ($)
net_main_usd = 3.25 - 0.1092 = 3.1408 ($)

- Sell DOWN at 52 cents.
sell_opposite_price = 52 (cents).
receive_opposite_usd = buy_main_amount * sell_opposite_price = 6.25 * 52 / 100 = 3.25 ($)
fee_opposite_sell = 6.25 * 0.07 * 52 / 100 * (100 - 52) / 100 = 0.1092 ($)
net_opposite_usd = 3.25 - 0.1092 = 3.1408 ($)

total_usd = 3.1408 + 3.1408 = 6.2816 ($)
profit = 6.2816 - 6.0633 = 0.2183 ($)

2-2) If bought only main shares:
- Sell main shares at 30 cents by limit order.
If this limit order is not filled until the remaining time <= 30s, cancel this limit order.

After buying both main and opp shares, don't sell any shares if the remaining time <= 30s.
Once sell shares with profit, don't buy other shares within 10s.
