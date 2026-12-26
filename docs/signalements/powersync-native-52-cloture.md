# Commentaire de clôture à poster sur powersync-native#52

Issue : https://github.com/powersync-ja/powersync-native/issues/52
Le commandement poste ce texte. La série B est jouée (45 passes, 0 crash, 26/12/2026) : la ligne de résultat est complétée.
Il n'est pas envoyé depuis ici.

---

Closing this: the cause does not appear to be in PowerSync.

Our heap corruption matches a bug in Tauri's Windows runtime, tauri-apps/tauri#15408, fixed by tauri-apps/tauri#15411 (Tauri 2.13). A WebView2 custom protocol request can reach Tauri on a thread other than the main one. If that path clones a `Webview`, it also clones tao's event loop window target, which holds an `Rc<EventLoopRunner>`. The non-atomic reference count is then updated off the main thread, which can free the object too early and corrupt the process heap.

That fits what we saw: the failure was detected at different, unrelated sites (`reqwest` connection drop, SQLite schema reset, `emit_js`, and `StreamingSyncIteration::apply_transition`), and the instruction that first wrote out of bounds was never on the faulting stack. As you pointed out, the PowerSync frames were where the corruption was detected, not where it came from.

We upgraded to `tauri` 2.13.1 (`tauri-runtime-wry` 2.14.0, `tao` 0.38.0) and left `powersync` 0.1.1 and `powersync_core` unchanged.

Since the upgrade we ran the same end-to-end scenario 45 times in a row with a debugger attached: 0 crashes. Before it, on the same scenario, we had seen 5 crashes in 15 passes.

Thank you for taking the time to look at the trace, and sorry for the noise.
