# Design direction

Recorded 2026-12-31. Applies to the side panel, the options page and the popup.

Direction:        developer tool / AI-native, compact operating surface
Rationale:        the primary task is one repeated action: capture page context,
                  write a prompt, send it, then watch the agent run. Users scan
                  state (connected, streaming, queued, stopped) rather than read
                  long pages, so density and clear state marks win over ornament.
Density:          compact; 13-14px UI text, 12px captions, 4/8/12/16 spacing
Type:             system sans (kit font stack), monospace for identifiers and
                  tool output, tabular numerals for elapsed time
Colour:           neutral surfaces from the shared design kit; one committed
                  blue accent for the send action, links and focus; status hues
                  only for connected/ok, warning and error
Navigation:       none; one panel with a composer, progressive disclosure for
                  session settings and advanced setup
Deliberately not: gradients, glassmorphism, stat cards, a sidebar, decorative
                  shadows, marketing copy

Change class for 0.10.2: tune-up / polish pass. No DOM ids, roles, class names,
copy or behaviour change. Layout order is unchanged; spacing, type, colour
tokens, control states and surface treatment are aligned across the three
surfaces. Token values are sourced from the shared kit
(`SharedData/Projects/_design/kit/tokens.css`); the accent blue is the
extension's existing `#0b57d0` / `#a8c7fa` pair, kept as product identity.

Verification: `npm test`, `npm run qa:ui`, and `node test/design-shots.mjs`
(rendered screenshots at 320/400px in light and dark, options page shots,
overflow geometry and measured contrast pairs).

## Panel zoom (0.11.0)

The side panel supports 80–200% zoom, persisted in extension storage. Ctrl/Cmd
`+`, `-` and `0` work with main-keyboard and numpad equivalents. A non-default
zoom shows a percentage reset badge. Height is compensated for CSS zoom; at
175–200%, secondary regions get their own scroll areas so the prompt remains
reachable without horizontal overflow.
