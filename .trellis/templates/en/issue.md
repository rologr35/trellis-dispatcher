## Context

{{What happens today, with what was measured or read, and why it changes.}}

Depends on: {{the issues that must be closed first (owner/repo#n), or a tag or a decision a person confirms; delete the line when there are none}}

## Approved plan

1. {{One step a commit can carry, with the file or the function it changes.}}

Out of scope:
- {{What a reader would expect here and is left out}}. Source: {{the issue, the decision or the measurement that leaves it out; delete the list when nothing is}}.

## Layers and files

- {{Each file that changes, as its path from the root of the repository, in backticks.}}
- **New**: {{the files this adds, in backticks; delete the line when there are none}}

## Risks

Gates: {{none, or the names of the [gate] its files match, separated by commas}}

Needs: {{what a run cannot take: a credential, a step of a person; delete the line when there is nothing}}

{{The ratchet it loosens, what could break and why it is accepted.}}

## Verification

- {{Each test or command, with the result that proves the change.}}

{{The class measures complexity alone. S: the change follows a pattern already in the tree. M: a new piece (a command, an endpoint, a screen) through the layers it needs, next to a pattern it follows. L: a new concept of the domain, a change across every consumer of one, or a failure without a known cause. A gate never raises it: what a gate asks (a person's decision, the deeper review, the model, the merge), it asks at any class. Delete this line.}}

Complexity: S
