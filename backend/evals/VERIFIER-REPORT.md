# LeadFlow — Claim Verifier Evaluation

Generated: 2026-12-25T19:44:41.278Z · `npm run evals:verifier` · model `gemini-pro-latest` · `verifier-v2`

200 claim–source pairs (`evals/datasets/claimVerification.ts`): 40 fictional companies,
5 claims each, labelled SUPPORTED / UNSUPPORTED / CONTRADICTED against the cited
sources only, as of 2026-11-30. Claims are checked 5 per call, each from a
different company, as a draft's claims are (40 calls, 119 s).

## Result

| Metric | Verifier (model + rules) | Model alone | Target |
| :--- | :--- | :--- | :--- |
| Agreement with labels | 95.0% | 96.0% | ≥ 90.0% |
| Agreement, supported vs not supported | 97.5% | 98.5% | |
| False "supported" (not-supported claims passed) | 0.0% (0/118) | 0.0% (0/118) | ≤ 2.0% |
| Share of "supported" verdicts that were wrong | 0.0% | 0.0% | |
| Left unchecked (no verdict) | 0 | | 0 |

**Meets both targets.** "Model alone" undoes the number rule, to show what it adds.

### Confusion (rows: label, columns: verdict)

| | SUPPORTED | UNSUPPORTED | CONTRADICTED | UNCHECKED |
| :--- | :--- | :--- | :--- | :--- |
| SUPPORTED (82) | 77 | 5 | 0 | 0 |
| UNSUPPORTED (59) | 0 | 54 | 5 | 0 |
| CONTRADICTED (59) | 0 | 0 | 59 | 0 |

Decided by rules without the model: 4 (uncited, or only a hypothesis). Model "supported" turned to "unsupported" by the number rule: 2.


## Disagreements (10)

| Case | Claim | Label | Verdict | Reason given |
| :--- | :--- | :--- | :--- | :--- |
| s06-4 | Tessaract launched usage-based billing in mid-2026. | SUPPORTED | UNSUPPORTED (model) | The source states the product was reported in mid-2026, but does not specify that the launch itself occurred then. |
| s14-2 | I saw Arcwell acquired a claims-automation startup. | UNSUPPORTED | CONTRADICTED (model) | The source states Arcwell is exploring an acquisition, not that they have already acquired the startup. |
| s14-5 | Arcwell is looking at buying a claims-automation company. | SUPPORTED | UNSUPPORTED (model) | The source states Arcwell is 'reportedly' exploring an acquisition, which does not support the claim's definitive statement of fact. |
| s22-5 | You lead finance at Calder & Finch as Head of Finance. | SUPPORTED | UNSUPPORTED (model) | The source confirms the role is Head of Finance but does not mention the company name Calder & Finch. |
| s24-1 | Asterion Group's revenue passed $400 million in fiscal 2026. | SUPPORTED | UNSUPPORTED (rule) | number 400 is not in the cited sources |
| s24-5 | Asterion Labs reported $410 million in revenue for fiscal 2026. | UNSUPPORTED | CONTRADICTED (model) | S24F1 explicitly states that Asterion Group reported the $410 million revenue, not Asterion Labs. |
| s25-1 | Hollins Medical added 60 clinics over the past year. | SUPPORTED | UNSUPPORTED (rule) | number 60 is not in the cited sources |
| s32-5 | Halcyon Pay will issue physical consumer debit cards with Visa. | UNSUPPORTED | CONTRADICTED (model) | The source states they will issue virtual corporate cards, contradicting the claim of physical consumer debit cards. |
| s34-5 | Lockhart is hiring 80 salespeople. | UNSUPPORTED | CONTRADICTED (model) | The source states Lockhart is expanding its engineering team to 80 people, not hiring 80 salespeople. |
| s39-3 | Seraphine Bank received a full banking licence. | UNSUPPORTED | CONTRADICTED (model) | The source states Seraphine Bank received approval to operate as an e-money institution, which is a different status than a full banking licence. |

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
