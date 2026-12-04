# 输入框的发送与停止按钮

> 迁自 `DESIGN.md` §2、§14.4，规范效力不变。文中未注明文档的 `§N` 均指 [DESIGN.md](./DESIGN.md)。
> **读取时机**：改动输入框的发送 / 停止按钮、工作中光晕或伙伴私聊输入框的通话按钮之前
> **适用路径**：`apps/desktop/src/renderer/components/new-chat/SendButton.tsx`

### Working glow colors

- **Composer Stop working glow (owner-approved 2026-11-18, Design Lab send-button v5; simplified 2026-12-02)** — while an AI turn runs, the Desktop composer Stop button (`SendButton`, `.composer-send-beam` in `globals.css`) carries a rainbow comet beam around its edge using eight registered hues (green `#32C850`, teal `#1EB9AA`, orange `#FF7828`, violet `#6446FF`, pink `#F032B4`, purple `#B428F0`, blue `#288CFF`, red `#FF3264`) plus a subtle white comet-head highlight on dark discs (Light themes); on light discs (Dark themes and `atom-one-light`) the beam keeps saturated hues without a dark wash so it stays clearly legible. It means only “the AI is working”; it never appears on Send, idle, disabled or any other control, and the rest of the button stays neutral-inverse. Motion: [Composer motion](#composer-motion) below and the Composer Stop working glow row in [exceptions/motion.md](./exceptions/motion.md#registered-looping-indicators).

### Working glow gradients

- **Composer Stop working glow** — the rim, inner glow and bloom of the registered working glow ([working glow colors](#working-glow-colors) above; motion in [exceptions/motion.md](./exceptions/motion.md#registered-looping-indicators)) use radial and conic gradients clipped to the 30px Stop button; masks inside it are alpha-only. Not a surface treatment for anything else.

### Composer motion

**Desktop companion composer action.** An idle
one-to-one companion composer shows dictation and a call action. A visible prompt
recommendation keeps the call action available; its
Tab/click acceptance and Enter send remain available. An accepted or typed draft,
attachments or browser comments replace the call with Send in the same 30px circular
target. Crossfade the icon layers and scale 55% ↔ 100% on
`--motion-enter` (250ms) / `--motion-ease-move`; keep the shell, hit target and dictation
position fixed, with no bounce. CSS transitions retarget from their current values.
Respect reduced motion, retain keyboard focus, and reject a press whose action changes
before activation. Recording/refinement, Stop, Queue and queue editing retain their
existing actions. Other composers keep their existing behavior.

**Desktop composer send / stop (updated 2026-12-04; supersedes 2026-11-18 send-button v2–v5).**
`SendButton` (every composer, plan feedback and group chat) is a 30px circle like the dictation
button beside it; with nothing to send it keeps the neutral-inverse fill at 40% opacity and fades
to full over `--motion-fast` when the draft becomes sendable. The circular fill stays at a
constant diameter on press (no 1px inset retraction): hover draws the paper plane back 1px along
its horizontal tail axis (`--motion-enter`), and press coils it deeper (`-1.8px`,
`scale(0.95, 1.02)`, `--motion-instant`). Send → Stop (click or Enter-to-send): a single
left→right conveyor relay (`1.9 × --motion-base`, 380ms; Enter-to-send adds a brief 12% recoil
before launch) slingshots the plane out the right rim with two faint horizontal slipstream wakes
(`.composer-send-wake`), followed after a ~55ms breath (50%) by the 10px square gliding in from
the left rim with a light braking settle (`1.5px` micro-overshoot registered here for this relay),
while the working glow blooms in; if a send stays non-streaming past the 650ms IPC wait, the plane
glides back in from the left (`1.25 × --motion-base`). When the turn ends or Stop is pressed, the
square exits right (`--motion-fast`), the plane glides back from the left rim (`1.35 × --motion-base`
after `0.5 × --motion-instant`, matching braking settle), the glow keeps turning while it fades
out, and only then does an empty composer dim back to 40% (delayed by `--motion-enter`). The main
slot keeps one mounted button for send, stop and call so these transitions can play and focus
survives. A secondary Stop opens from zero width (`--motion-base`) without moving dictation or
Send. While a dictation long-press hovers Send as its release target, Send scales to 106% with a
1.5px `--text-secondary` ring. The dictation button records with three `--settings-badge-error`
level bars and a timer. On recording start the bars ripple once (except in reduced motion), then
settle at the quiet baseline. Live microphone levels (40 ms windows) take over as soon as sound
arrives; its width uses `--motion-base` / ease-move and the mic, bars and refining spinner
cross-fade (`--motion-fast`); busy states are not dimmed. All motion lives in `globals.css`
(`.composer-send*`) using compositor-only `transform` + `opacity` scaled from motion tokens;
reduced motion skips the launch choreography, switches instantly and keeps the glow still.
