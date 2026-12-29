# Sort by urgency, ask before refunds

One model step rates a customer message (what it is about, and how urgent), then a branch decides what happens. A
refund always stops at an approval step: nothing reaches billing until a person says yes. Replay uses the recorded
answer in `fixtures/`, so it needs no key, and the recorded message is a refund, so the first run waits for your OK:

```
kampong run agent.yaml --input "" --tools replay --model replay --fixtures fixtures
```

The recorded answer was written for the sample text in `vars`, not produced by a live model. To run it live, set
`OPENROUTER_API_KEY` (or change the `model` block to any provider) and drop `--tools replay --model replay`.
Change the text in `vars` and Replay will say it has no recording for it; that is the point of a recording.
