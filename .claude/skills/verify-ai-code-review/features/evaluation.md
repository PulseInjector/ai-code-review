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

The eval area also checks the build import boundary, discovery-only worker
wire contract, production handoff rejection, and Control A against a loopback
provider. Both paired and full-flow journeys run three repeats. Every HTTP
request is checked for label and oracle sentinels. Paired observations share
candidate digests and physical run IDs; full-flow Arm A has only a discovery
session, and Arm B has discovery and verification sessions.
