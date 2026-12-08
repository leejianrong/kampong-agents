# Umbrella check

The smallest useful workflow. It asks a free weather service for today's chance of rain, compares it with a
threshold, and shows you a message. No model, no account, no key.

```
kampong run agent.yaml --input "" --tools replay --fixtures fixtures   # recorded answer, works offline
kampong run agent.yaml --input ""                                      # live: needs the internet only
```

## What to change

- `city`, `latitude`, `longitude`: where to look. The city is only used in the message.
- `threshold`: the percent chance of rain at which it tells you to bring an umbrella.

## How it works

1. `weather` calls the Open-Meteo forecast for one day (no key needed).
2. `chance` picks out today's chance of rain.
3. `rain` branches on `chance.percent >= vars.threshold`.
4. A `show` step says either "Bring an umbrella" or "No umbrella needed".

The recording in `fixtures/` is real data from Open-Meteo for London, so Replay shows the umbrella message.
