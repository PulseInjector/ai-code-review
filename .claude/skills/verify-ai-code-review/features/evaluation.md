# Evaluation

Run `bun run verify --area eval` for hand-computed metric vectors, explicit
unknown and zero-denominator states, predecessor-DAG conflicts and merges,
frozen failed-run denominators, and reports reconstructed after scratch
deletion. These checks do not contact a model.

Evaluation owns pinned batch journals. `eval report` and `eval compare` use
durable batch IDs and need no surviving fixture or model session. Failed and
unfinished slots remain in the frozen known-defect denominator. Empty price
tables produce unavailable money cost. Candidate claims need adjudication
before ratios or comparisons can justify promotion.
