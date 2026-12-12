# Durable workflow

Applies when state must survive retries, crashes, or concurrent actors.

In the state flow, mark every transition that changes durable state, including timer- and external-driven ones. For each, define the outcome of duplicates, races, and timeouts.
