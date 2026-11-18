# Scheduling verification · 19 November 2026

Google-connected chats support up to eight explicit scheduling operations in one preview. The preview preserves the author’s order. A single clear creation still runs directly. Each confirmed group reports its own result per record and offers Undo for each eligible write.

| Scenario | Verified behavior |
| --- | --- |
| «Какие таски есть?» followed by a correction | Both phrases query the main Google Tasks list directly. A typed read never enters the write planner. |
| «Убери таск про питч перед компания в джео … вместо неё сделай задание про 10 холодных звонков» | A unique older task is matched privately despite inflection and transliteration. Confirmation replaces its title, clears the old body and due date, and preserves the record ID. Undo restores the old values. Two possible matches require clarification. |
| Task first, meeting first, and eight mixed operations in both orders | Creation, title edit, completion and rescheduling pick the correct provider and ID. Calendar moves keep duration, and task due values remain dates. |
| «Перенеси задачи „Отчёт“ и „Презентация“ на пятницу», «закрой обе» | The first form selects each quoted task by title. The short form uses a fully applied task-only group from the immediately preceding agent exchange within ten minutes. A different chat, intervening task list, stale version, or incomplete group blocks the reference. |
| One or two meetings from a weekly series | Exact title plus the current day selects individual occurrences. A move and Undo preserve the series and the neighboring occurrences. Changing the entire series or all future occurrences still requires Calendar. |
| Ambiguity, version conflict, uncertain network response and retry | Ambiguity blocks the entire preview. After confirmation, version conflicts and confirmed writes are reported separately. Retries avoid redispatching uncertain changes and avoid repeating already applied writes. |

The native test suite passed **451 tests**, including **25 scheduling integration scenarios**. The scheduling scenarios use synthetic rows and the application’s Google JSON adapter with simulated HTTP. They verify repeat instances, task replacement, version checks, ownership, write order, and recovery.

The live Gemini `gemini-3.1-flash-lite` text suite returned 12 valid plans in English, Russian, Kazakh and mixed wording. The strict intent and field scorer passed **11/12**. The remaining mixed-language plan omitted the original recurrence date. The agent extracted the original date from the authored clause independently. The first schema was too complex for Gemini and produced HTTP 400. The current wire schema delegates the full count and operation checks to the local parser.

A live isolated application run passed five scenarios using Gemini, Google Calendar and Google Tasks. It created a task and meeting, moved the meeting while renaming the task and creating another, rescheduled both named tasks using one verb, completed both with a short reference, and undid one completion. It also replaced a task in place and restored the old title and due day. Fresh Google reads confirmed all results and removal of the three synthetic records. Recurrence was tested with simulated provider HTTP. The live run used an isolated application journal and sent no Telegram messages.

The schedule planner fixture check runs without credentials.

```powershell
npm run build
npm run eval:planner -- --suite schedule --check-fixtures
node --test dist/test/mixed-schedule-scenarios.test.js
```

For a live planner-only run with a configured Gemini key, use `npm run eval:planner -- --live --suite schedule --limit 12 --delay-ms 1200`. This evaluates synthetic plans and performs no Calendar or Tasks writes.
