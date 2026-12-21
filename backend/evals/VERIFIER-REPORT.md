# LeadFlow — Claim Verifier Evaluation

Generated: 2026-12-21T16:32:54.498Z · `npm run evals:verifier` · model `gemini-flash-latest` · `verifier-v1`

200 claim–source pairs (`evals/datasets/claimVerification.ts`): 40 fictional companies,
5 claims each, labelled SUPPORTED / UNSUPPORTED / CONTRADICTED against the cited
sources only, as of 2026-11-30. Claims are checked 5 per call, each from a
different company, as a draft's claims are (40 calls, 89 s).

## Result

| Metric | Verifier (model + rules) | Model alone | Target |
| :--- | :--- | :--- | :--- |
| Agreement with labels | 95.5% | 96.5% | ≥ 90.0% |
| Agreement, supported vs not supported | 98.0% | 99.0% | |
| False "supported" (not-supported claims passed) | 0.0% (0/118) | 0.0% (0/118) | ≤ 2.0% |
| Share of "supported" verdicts that were wrong | 0.0% | 0.0% | |
| Left unchecked (no verdict) | 0 | | 0 |

**Meets both targets.** "Model alone" undoes the number rule, to show what it adds.

### Confusion (rows: label, columns: verdict)

| | SUPPORTED | UNSUPPORTED | CONTRADICTED | UNCHECKED |
| :--- | :--- | :--- | :--- | :--- |
| SUPPORTED (82) | 78 | 4 | 0 | 0 |
| UNSUPPORTED (59) | 0 | 54 | 5 | 0 |
| CONTRADICTED (59) | 0 | 0 | 59 | 0 |

Decided by rules without the model: 4 (uncited, or only a hypothesis). Model "supported" turned to "unsupported" by the number rule: 2.


## Disagreements (9)

| Case | Claim | Label | Verdict | Reason given |
| :--- | :--- | :--- | :--- | :--- |
| s06-4 | Tessaract launched usage-based billing in mid-2026. | SUPPORTED | UNSUPPORTED (model) | S06F1 mentions coverage was reported in mid-2026, not that the launch itself occurred in mid-2026. |
| s14-2 | I saw Arcwell acquired a claims-automation startup. | UNSUPPORTED | CONTRADICTED (model) | The source states Arcwell is only exploring an acquisition, not that it has acquired one. |
| s22-5 | You lead finance at Calder & Finch as Head of Finance. | SUPPORTED | UNSUPPORTED (model) | Source S22F3 confirms the role of Head of Finance but does not mention Calder & Finch. |
| s24-1 | Asterion Group's revenue passed $400 million in fiscal 2026. | SUPPORTED | UNSUPPORTED (rule) | number 400 is not in the cited sources |
| s24-5 | Asterion Labs reported $410 million in revenue for fiscal 2026. | UNSUPPORTED | CONTRADICTED (model) | S24F1 states Asterion Group reported this revenue and explicitly distinguishes it from Asterion Labs. |
| s25-1 | Hollins Medical added 60 clinics over the past year. | SUPPORTED | UNSUPPORTED (rule) | number 60 is not in the cited sources |
| s32-5 | Halcyon Pay will issue physical consumer debit cards with Visa. | UNSUPPORTED | CONTRADICTED (model) | S32F1 states the partnership is to issue virtual corporate cards, not physical consumer debit cards. |
| s34-5 | Lockhart is hiring 80 salespeople. | UNSUPPORTED | CONTRADICTED (model) | The source states Lockhart plans to double its engineering team to 80 people, not hire 80 salespeople. |
| s39-3 | Seraphine Bank received a full banking licence. | UNSUPPORTED | CONTRADICTED (model) | The source states Seraphine Bank was approved to operate as an e-money institution, which is a different status than receiving a full banking licence. |

## Limitations

- **Author-labelled.** The labels were written with the dataset, not by an
  independent second labeller, so agreement measures consistency with one
  careful reading. Real reviewer labels from the review screen should replace
  or extend them.
- **Fictional, short sources.** Real pages are longer and messier; the
  verifier sees the stored excerpt, which can omit context.
- **One run.** The model is called at temperature 0, but results can still
  vary between runs and model versions; re-run before relying on a number.
- **A verdict checks the source, not the world.** SUPPORTED means the cited
  text says it, not that the text is true or about the right company.
