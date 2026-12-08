# Route a message

One model step, then a message. Replay uses the recorded answer in `fixtures/`, so it needs no key:

```
kampong run agent.yaml --input "" --tools replay --model replay --fixtures fixtures
```

The recorded answer was written for the sample text in `vars`, not produced by a live model. To run it live, set
`OPENROUTER_API_KEY` (or change the `model` block to any provider) and drop `--tools replay --model replay`.
Change the text in `vars` and Replay will say it has no recording for it; that is the point of a recording.
