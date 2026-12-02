---
name: storm-surge-event
description: Peak water level and storm surge at a place during a storm or flood on specific dates.
---
Steps:
1. geocode(place) -> find_stations(lat, lon, 50). Use the nearest gauge.
   Outside the US use find_stations(..., source="uhslc"): PSMSL has no hourly data.
2. Dates as YYYYMMDD. If the user gives a storm name without dates, use the
   dates you know, say so, and add 2 days on each side (max 31 days).
3. get_water_levels(station_id, begin_date, end_date).
4. Answer: peak water level (with the datum the tool reports) and time, peak
   surge (observed minus tide; approximate for uhslc gauges) and time, gauge name and id, CSV path.
   Times are GMT; convert to local time (US Eastern is GMT minus 4 h in summer).
