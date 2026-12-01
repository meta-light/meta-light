The engine/, core/ and strategies/ folders contain code derived from the  QuantJourney Backtester.

[QuantJourney Backtester](https://github.com/QuantJourneyOrg/quantjourney-bt)
Copyright (c) 2026 QuantJourney
Licensed under the [Apache License, Version 2.0](https://github.com/QuantJourneyOrg/quantjourney-bt/blob/main/LICENSE)

Modifications: the strategy examples (strategies/weights/, strategies/orders/, strategies/walkforward.ts) and the backtest engine (engine/) were translated from Python to TypeScript. The pandas-based code was rewritten on a small Frame matrix type (core/frame.ts), the cloud data client, plotting, CLI, reporting and Optuna optimizer were dropped, and some behavior differs; see strategies/README.md for the known differences.
