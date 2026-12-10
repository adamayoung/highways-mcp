# Design

The full technical design (sources, terms, budget maths, phase 2) is a Claude Doc:
https://claude.ai/artifact/U773Tp2u1Hcc9freo47rZB (2026-12-10).

Decisions made since, or differing from it:

- TomTom Incident Details uses **v5** (key in the query string, never logged), not Orbis v2.
  The parser already accepts Orbis field names, so a switch is small.
- `route_check` doesn't list the roads on the route: that needs TomTom guidance, and we haven't
  confirmed it costs nothing extra.
- NH feeds re-pull their whole window each poll instead of `modifiedSinceDateTime` deltas.
- Items on the other carriageway (by the route's bearing at that point) are left out of
  `route_check`.
