---
name: sea-level-outlook
description: Expected sea-level rise at a place in the next few years (e.g. "next 10 years at Wilmington", "by 2035 in Boston", "Hong Kong by 2040").
---
Steps:
1. geocode(place) -> find_stations(lat, lon, 50). Use the nearest gauge with a
   long record (NOAA in the US, psmsl: elsewhere).
2. years_ahead = years after 2025 ("next 10 years" = 10, "by 2040" = 15). Max 30.
3. project_sea_level(station_id, years_ahead).
4. Answer:
   - "If the past 30 years' rate (R mm/yr) continues: about X mm by YEAR
     (range A to B for the trend; any single year could be C to D)."
   - The full-record rate, and for US gauges the NOAA 2022 Intermediate
     scenario rise (Low to High range).
   - One sentence: this is an extrapolation of past data, not a physical
     projection, and it includes land sinking or rising.
   - The plot file path.
