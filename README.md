   # Super-Spec

   Flow-based Spec-Driven Development package for the Pi harness to turn business requirements, user
 flows and edge cases into linked immutable specs.

   ## Installation

   With [Pi](https://pi.dev/) installed, run the following:

   ```sh
   pi install git:github.com/ainobodirou/super-spec
   ```

   Launch Pi from your project directory and run `/spec checkout` to create or resume a flow named
 `checkout`.

   ## Package ships with:

   - **Two skills:** `spec-qa` for QA spec drafting and `spec-roast` for spec review.
   - **JSON schemas:** one for specs and one for the terms glossary.
   - **`spec_update` tool** to iteratively fill your schemas.
   - **`/spec` command family:** create, list, review and remove specs.
   - **Tests and package metadata.**

   ## How it works

   1. **Draft.** `/spec <flow>` creates or resumes an existing flow draft. The agent reads the saved
 spec and project glossary, checks relevant code, and asks one question at a time about the happy
 path, requirements, failure cases, components, and interfaces.
   2. **Save.** The agent records each settled answer through `spec_update`, validating changes and
 assigning stable IDs. Once complete, the agent marks the draft `filled` and stops.
   3. **Review.** Run `/spec <flow>` again on a `filled` draft. The command starts a separate review
 session and asks you to confirm a different model before review begins. The reviewer proposes one
 fix at a time for your decision, then requests final approval. Approved specs are read-only through
 Super-Spec.

   Files are stored relative to Pi’s working directory: the flow in `specs/<flow>.yaml`, the shared
 glossary in `glossary.yaml`, and the flow ID history in `specs/.ids.json`. The package ships
 schemas, not your project’s specs.

   ## Command reference

   | Command | What it does |
   | --- | --- |
   | `/spec <flow>` | Creates or resumes a draft, starts a separate review session for a `filled` flow, or shows an approved flow without editing it. |
   | `/spec list` | Lists flows in the current project and shows their status. |
   | `/spec remove <flow>` | Permanently deletes the flow and resets its ID history after confirmation. The glossary is unchanged. |

   ## How do I use it best?

   Start with defining a well-scoped `<flow>` business requirement and happy path.

   Run `/spec <flow>` from your project directory to start or resume your existing draft.

   Pi agent will ask you one question at a time:

   - What's the happy path/what are the success criteria?
   - What are the business rules?
   - What could go wrong/failure cases?
   - What are the components enabling your flow?
   - What are the interfaces used by the components?

   Each settled answer is saved to the draft. Once the draft is `filled`, run `/spec <flow>` again to
 review it with `spec-roast` in a separate session.

   **Accept | Reject | Clarify** the proposed changes. When the review is done, approve to make the
 spec read-only.

   ## Tests

   From the package root, run:

   ```sh
   npm ci
   npm test
   ```
