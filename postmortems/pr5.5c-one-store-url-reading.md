# Postmortem: one reading of a store URL, after the review of the read-only CLI's last fold

The operator CLI answered two questions about a store URL, what its target is and whether it is safe to hand on, by a reading of its own, and then handed the URL's text to the store's driver, which read it again by other rules. The last fold of the read-only CLI's pull request added to that reading, and the pull request merged before any review read the fold. One review read it afterwards, on main at `e313586`, and returned 13 findings, all of which stood there. The worst printed part of a credential with no `--reveal`, and the next let `migrate --yes --target` pass its check for one host and change a database on another. This change replaces the two readings by one: each store package reads its URL once, the CLI names the store from that reading, and the driver is handed the reading and not the text. Nothing released holds the defects, because the CLI package is private and unpublished.

**This document is adversarial toward the MACHINERY and blameless toward
people.** Never "who wrote it", "should have noticed", "was careless" — those
explain nothing and are not actionable. Always "what would have made this
unwritable, or caught it without a human looking". Every section below asks a
question whose comfortable answer is the wrong one; if a section is easy to
fill in, it has not been answered yet.

## Severity

All 13 were on main when the review ran, so nothing here "would have shipped": it had merged. The CLI is not released, which is the only reason no operator met them.

The worst is finding 1. A MySQL URL whose query held a password with an unencoded `&` in it made the driver print the password's tail on standard error, in a warning about an option it did not know, on `doctor` with no `--reveal`. The promise the CLI makes about a credential is that no part of it prints, and the sweep that holds the promise was green.

Finding 2 is the next. `migrate --yes --target <host>` exists so that a migration cannot run against a database the operator did not name. The check compared the name to the host the CLI read from the URL, and the PostgreSQL driver takes `host` and `port` from the URL's query when they are there. A URL that named one host before its path and another in its query passed the check for the first and was dialed at the second.

Findings 3 and 4 are a URL opened that should have been refused, and a wrong exit code for one that was refused late. Findings 5 to 8 are a migration note that said reads and writes go on where they wait, advice in a refusal that was false for three shapes of URL, a file path printed that the client never opens, and a flag `migrate` did not take. Findings 9 to 13 are the design that made the first four possible, a cleanup, three conditions no case held, and sentences in the documents that were not true.

## Findings

| # | Defect | Impact | Layer that should have caught it | Why it could not | Mechanism (ladder rung) |
|---|--------|--------|----------------------------------|------------------|-------------------------|
| 1 | A MySQL URL with `?password=abc&<tail>` made the driver print `<tail>` in a warning, on `doctor` with no `--reveal`. | Part of a credential in a terminal or a log. | The credential sweep of the redaction cases. | Its URLs were a list written by hand, and none held a credential in its query. The refusal it relied on looked for an `@` after the host and nothing else. | Each store takes a closed set of query members and refuses any other by a fixed sentence, and its driver is handed fields and never the URL's text (rung 1 at the CLI, whose opener takes a reading that holds no text; rung 3 inside a store, by cases and mutations). The generated sweep writes a secret into every position (rung 3). |
| 2 | `--target` was checked against the host the CLI parsed, and the PostgreSQL driver takes `host` and `port` from the query, as MySQL's takes a socket path. | `migrate --yes --target a` changes the database at `b`. | The cases of the target check. | They compared the target to the CLI's own reading. No case observed where a driver connects. | The target and the host and port a driver is handed are members of one reading, made in one function of the store package (rung 3: one definition, held by cases and mutations, not by a type). The sweep records every connection a command asks for and holds it to the host `--target` names (rung 3). |
| 3 | `postgres:user:pw%40host/app`, a URL with no `//`, was taken, with an empty target. The refusal of the same URL with a plain `@` advised writing `%40`. | A URL the driver reads as an empty host and a database named by the rest. The advice led to it. | The case of the `@` refusal. | It held that the URL with `@` is refused. Nothing held that the URL the advice gives is taken as meant. | Core's one reader requires the scheme, `//` and a host, with the mutation `store-url-needs-its-slashes`, and the sweep has rows with no `//` on every server scheme (rung 3). |
| 4 | A PostgreSQL URL whose database name does not percent-decode exited 6 with the driver's `URIError`. The same URL on MySQL exited 2. | A usage error reported as an unavailable store, on one dialect. | The case of a URL the store's client refuses. | It ran where MySQL's pool parses the URL as it is made. PostgreSQL's pool parses nothing until its first connection. | Decoding is in core's one reader, for every dialect, with one mutation for each decoded part, and the sweep writes an undecodable value in every position of every scheme (rung 3). |
| 5 | MySQL's note for schema version 10 said reads and writes are allowed while the statement runs. DESIGN.md records a read and a write waiting behind it. | An operator plans a migration window that is wrong. | Nothing. No case reads one dialect's note against another's or against DESIGN.md. | The note is prose. | The sentence is corrected, and was printed once on MySQL on another machine. No mechanism. |
| 6 | The refusal's advice was false for three shapes. It said to write `%40`, which the PostgreSQL driver did not decode in a database name. It refused a backslash with a sentence about `#`, `/` and `?`. It refused PostgreSQL's socket form as a URL that does not parse. | An operator follows advice into another refusal or a database of another name. | The refusal's cases. | They held the refusal and not what follows the advice. | Each refusal is now a fixed sentence of the reader that made it. The reader that advises `%40` is the one that decodes it, a backslash is one of a user name's characters or refused in a host, and a URL with no host is refused as one that must name a host. Nothing holds that advice is true (recorded below). |
| 7 | On a read, `file://data/db.sqlite` was answered with `/db.sqlite`, a path the client never opens. | A message that names a file that is not the store. | The case of the file path a read names. | The CLI derived the path by its own parse of the URL. | The reading's `file` is the path the store hands the client, a `file:` URL with a host is refused, and the sweep's file case creates a file through a write and holds it to the path `--target` names (rung 3). |
| 8 | `migrate` took no `--reveal`, so the message of a store that refused it could not be printed. | An operator cannot see why a migration failed. | The walk of the command table in the redaction cases. | It plants a sentinel in what a command prints, and `migrate` prints no value a user wrote, so the walk had nothing to say about it. | A walk case that every command that opens a store takes `--reveal`, and two cases of `migrate` (rung 3). |
| 9 | The URL was read twice: by the CLI, to name and to refuse, and by the driver, to connect. | The cause of findings 1 to 4. | The design. | A model of another program's reader was the design. | The rule itself: one reading, in the store package. |
| 10 | `main()` and `openStore` each derived the target, the scheme was read three times, and one check could not be reached. | None seen. A second derivation is where a second answer comes from. | Nothing. | No case counts derivations. | The CLI's opener takes the reading and no URL, so there is nothing to derive from (rung 1). |
| 11 | Three conditions of the CLI's reading were held by no case and no mutation. With `wss:` removed from its table of schemes, every CLI case stayed green and `--target`'s message printed part of a token. | A condition that guards a credential can be deleted unseen. | The mutation registry. | It holds a mutation for a condition someone registered, and nobody registered these. | The table with `wss:` is deleted with the CLI's reading, and needs no case. The other two remain, in core's reader, and each has a case and a mutation: three for the `/`, `?` and `#` that end the host, and one for a user name that does not decode. The reader's refusal cases are written as rows of marker, sentence and URLs, so a row with no marker is visible (rung 3). |
| 12 | Three places said the refusal models the parser every driver uses. The libSQL client splits a URL by a pattern of its own. | A reader trusts a property that was never true. | Nothing. No case reads prose. | The sentence is prose. | The three sentences are corrected or deleted with the code they described. No mechanism. |
| 13 | The postmortem of the read-only CLI said two of its six false negatives were "not run", and one row exhibited a client that is none of the three in the tree. | The audit that postmortem claims was not made. | The attestation script. | It checks that every section is present and filled, not that a false negative was run. | That section now says which rows were run and which were never written, and its first row names the real false negatives, which the review ran. No mechanism. |

## Detection ledger

A review read this fold only after the pull request had merged. That is the plain fact of this round: the fold was the last change of its pull request, the pull request's reviews had ended before it, and it merged tested and unread. The 13 findings are what the first read found.

| Detector | Findings | Ours? |
|----------|----------|-------|
| The review after the merge | 13 | No |
| This project's cases, lints, mutation registry and sweep, on main at the reviewed head | 0 | Yes |

Self-catch rate: 0 of 13, or 0% (previous round, the live week's record: 0 of 28, or 0%). The rate is not improving.

Not counted: three defects that the review did not report and this change's own checks found. Counting them would make the rate 3 of 16, or 19%, and they are kept out because the headline is what the machinery found of what the review found. Two were found by the new sweep, run against the source before the fix. A PostgreSQL URL with a `port` in its query that is not a number made `doctor --reveal` wait past 15 seconds, dialing a port that is no number. A PostgreSQL URL with `sslcert` in its query made `doctor --reveal` print the member's value inside the driver's own message. The sweep runs every command with the flag, where the most prints, and holds that a secret in any position prints in no stream. Both are the class of findings 1 and 2, a query member the driver takes and the CLI did not model, and the rule closes them with the rest. The third is the defect the fix introduced, in the section on fix-induced defects below. It was found by a fuzz that is not committed, so it is a probe of this fold and not a gate.

## Recurrence

**A credential that prints, and a target that is not the host dialed (findings 1 to 4 and 9).** This class has a mechanism from the review round of the read-only CLI: the refusal of an `@` outside the user name and password, and the credential sweep. Neither worked, and for one reason. The refusal modelled one parser, and no driver reads a URL by that parser alone: one reads the query for more members, one reads it for a socket path, one splits the URL by its own pattern. The sweep's URLs were written by hand from the same model, so it checked the shapes the model already knew. The mechanism checked "this text has no `@` where the model's parser would end the host". The property is "no part of the credential reaches a place that prints it, and the host named is the host dialed", and that is a property of what the driver does with the text. A credential that prints has now been found in every round that read this code: both rounds of the read-only CLI's review, and this one.

**A correction made in one place and left in another (finding 5).** This is the root cause the milestone close's round named. PostgreSQL's note for version 10 was right, DESIGN.md was right, and MySQL's note was not. Nothing was instituted against it then that reads a store's notes, and nothing is now.

**A condition with no case of its own (finding 11).** An earlier round found that two conditions of the wake surface could be deleted with every case green, and the mechanism it named, a mutation for each condition, generated and not registered by hand, stays an option that is not built. This round is the same class in another file. Registration by hand is the proxy: it checks the conditions someone thought of.

**A false negative imagined and not run (finding 13).** The rule that a false negative is written and run is in the template, and the attestation script reads the template's sections. It cannot tell a run from a sentence.

## Mechanism audit — the false negative of each

Each row was written into the tree, run, and removed, at the branch's head then. The first four ran the cases of all four readers, the sweep, the redaction cases and the opener's cases, 7 files and 47 tests, and the type check of the store package.

| Mechanism | Rung | Code that still has the bug and still passes |
|-----------|------|----------------------------------------------|
| The target and the host a driver is handed are members of one reading. | 3 inside a store. Semantic for the URLs a case writes, and nothing for the rest. | In the PostgreSQL reader, `host: sslmode === 'verify-full' ? 'elsewhere.example.io' : read.host`. All 47 tests pass and the type check passes. No case writes `sslmode=verify-full` and reads the host that is handed, and the sweep writes its secret as the member's value, which is refused. One function makes both members, and nothing makes them equal. |
| The closed set of query members. | 3. The set is a list in each reader, with a mutation that adds to it. | In the PostgreSQL reader, a pattern takes `service=<value>` out of the text before the one reader sees it, and hands the value as the host. All 47 tests pass. The sweep's member names are a list written by hand, and `service` is not on it. A second reader of the text can be written inside a store package. |
| A refusal is a fixed sentence that quotes nothing of the URL. | 3. The case compares the refusals of two URLs that share no value, and the sweep looks for four characters of its secret in a row. | In the PostgreSQL reader, a refusal of a database name longer than 63 bytes that quotes the name. All 47 tests pass. No case writes a value that long. |
| The sweep of a secret through every position. | 3. It runs against a port where nothing listens. | In the PostgreSQL executor, a line that prints the pool's password when a connection is made. All 47 tests pass. No test connects with a URL that holds a credential, because no test server takes a password. |
| Every command that opens a store takes `--reveal`, and `migrate`'s catch passes it on. | 3. The walk reads the command table, and two cases run `migrate`. | In `selftest`, the catch around a step with `reveal` replaced by `false`. All 318 tests of the CLI pass, in 26 files. The walk holds the flag in the table and not each catch that reads it. `migrate`'s own catch had the same gap until the second of its cases was added, and was seen to fail there by the same edit. |
| A case and a mutation for each condition of the readers. | 3, by registration. | The first row's code is one. The round met another: when the first forty-nine mutations were registered, every case was green while the reader named a port written `0443` as written and handed the driver 443. A fuzz found it, not a case. A mutation exists for a condition someone registered. |
| The libSQL store hands its client a URL rebuilt from the reading. | 3. The client takes only a URL, so it reads the rebuilt one again. | No plant is needed. `http://0x7f.1:<port>` is named by `--target` as `0x7f.1:<port>` and dialed at `127.0.0.1:<port>`, and the same for `127.1` and for the decimal form 2130706433. That is one address under two spellings, and the target check compares text, so it is a boundary and not a defect. It shows the second reading is there. A fuzz of 300,000 generated URLs compared the store's reading to the client's reading of the rebuilt URL, and found none that differ in host, port, path or token at this head. The fuzz is not committed. |

No mechanism here is rung 1 inside a store package. The one rung 1 claim is at the CLI: its opener's type takes a reading, and a reading has no member that holds the URL's text, so the CLI cannot hand the text on or read it a second time. A store package can do both, and the second and first rows show how.

## Fix-induced defects

One, and it is not among the 13. The fix that made the one reader, `c9f911e`, named a server's target from the host and the port as the URL writes them, and handed the driver the port as a number. A port written `0443` was named `:0443` and dialed at 443, so a `--target` check against the written port passed for a host and port that an operator comparing text would not recognise. The fuzz that compares the libSQL store's reading to its client's found it: of 300,000 URLs, 6,887 differed, every one by a zero before the port. The red is `43e1618` and the fix is `20bf777`, and a mutation holds it now.

The fix was tested again and not reviewed. No review has read any commit of this change.

## Evidence

- Red tests: commit `7686509`, probe `packages/cli/test/redaction.test.ts` `refuses a MySQL URL whose query holds a name the store does not take, with exit 2, and prints nothing of the name`, run and seen failing (1 test, with exit 6 and the name printed where exit 2 and nothing printed were expected) against `e313586`.
- Fixes: commit `c9f911e`, which turns it green; gate after the fix: the case passes by name, with the cases of the four readers.
- Red tests: commit `1e263b8`, probe `packages/cli/test/redaction.test.ts` `refuses a PostgreSQL URL whose query names a host or a port, with exit 2, so --target never names a host the driver does not dial`, run and seen failing (1 test, with exit 6 where exit 2 was expected) against `e313586`.
- Fixes: commit `c9f911e`, which turns it green; gate after the fix: the case passes by name.
- Red tests: commit `84f1086`, probe `packages/cli/test/redaction.test.ts` `refuses a server URL with no // after its scheme, with exit 2`, run and seen failing (1 test, with exit 6 where exit 2 was expected) against `e313586`.
- Fixes: commit `c9f911e`, which turns it green; gate after the fix: the case passes by name.
- Red tests: commit `fe535d3`, probe `packages/cli/test/redaction.test.ts` `refuses a database name that does not percent-decode with exit 2, on PostgreSQL as on MySQL`, run and seen failing (1 test, with exit 6 for the `postgres` scheme where exit 2 was expected) against `e313586`.
- Fixes: commit `c9f911e`, which turns it green; gate after the fix: the case passes by name.
- Red tests: commit `e322bc9`, probe `packages/cli/test/migrate.test.ts` `takes --reveal, and prints the store's own message with it and never without`, run and seen failing (1 test, with exit 2 and the kind `usage` where exit 6 and the store's message were expected) against `e313586`.
- Fixes: commit `c6e2654`, which turns it green; gate after the fix: the case passes by name, and the CLI's cases pass, 26 files and 320 tests.
- Red tests: commit `43e1618`, probe `packages/core/test/store-url.test.ts` `names the port in the target as the number a driver is handed, whatever zeros the URL writes before it`, run and seen failing (1 test here, with the target `db.example.io:0443` beside the port 443, and three cases of the sweep beside it, each with a line such as "dialed ZqXjKvQz:443 where --target names ZqXjKvQz:0443") against `c9f911e`.
- Fixes: commit `20bf777`, which turns it green; gate after the fix: 29 files and 204 tests, the type check, the lint and the format check.
- Red tests: none of its own for findings 5, 12 and 13, and this line cites no commit. They are a store's note and sentences of the documents, and no test reads prose.
- Fixes: commits `79b5a83` (finding 5) and `42c7dcc` (findings 12 and 13).
- The sweep is commit `a29ec2e`, made after the one reader. It was run against the source before the reader and seen failing by name, all 5 of its cases: 48 broken rows for PostgreSQL, 24 for MySQL, 74 for libSQL and 5 for a libSQL file, and 3 in the sample that runs the bin as a child process. Findings 6, 7, 10 and 11 have no red commit of their own: the one reader deleted the code each was in, and the sweep's rows and the readers' cases hold what replaced it. The walk case of finding 8 is commit `a53adb5`, seen failing by name with `--reveal` taken out of `migrate`'s flags: "expected [ 'migrate' ] to deeply equal []". The second case of `migrate` is commit `86d31fd`, seen failing by name with `reveal` replaced by `false` in the command's catch.
- Finder: the review after the merge, which ran as a subagent invoking the built-in code review skill, at xhigh, on main at its head then, on 2026-11-08, quoted verdict: "one store URL shape still makes the CLI print part of a credential on main (finding 1)" and "all 13 stand on main".
- What the review ran: each product finding's input against main, with the output in its report. For finding 11 it removed each of the three conditions in turn and ran the CLI's cases, 25 files and 310 tests, green each time. It also ran a fuzz of 60,000 URLs through the CLI's refusal and two drivers' parsers, of which 16,499 were taken, and found no piece of a password outside the driver's password field or in the target, with a control that bypassed the refusal and gave 7,035 reports in 20,000.
- Claims that did not reproduce: none of the 13. What the review said it did not run is the connect step of finding 3 and the client's own split of finding 12, which it read. This change ran the first: the readers refuse the URL, so no driver is handed it. What held, by the review's own probes: the `@` refusal was sound for a password in the user name and password position, and a libSQL token in the query did not print. The review noted that no test held the second, and the sweep holds it now. The review also noted, outside its range and not counted, that a MySQL URL's query could turn on pool options the store sets to false. The closed set of members closes that: MySQL's reader takes `ssl-mode` and refuses the rest.

## Root cause

The CLI answered questions about a URL with a model of a parser, while each driver read the same text by rules of its own. A model of another program's reader is a proxy for what that program does, and it is wrong wherever the program does more: reads a member of the query as a host, takes a socket path, splits by a pattern. Every product finding of this round is one place where a driver did more than the model.

The earlier round met the first of those places, a backslash, and corrected the model. That kept the design in which there are two readings to disagree, and it made the model look more like a property than it was: the refusal and its sweep were green, the documents said the refusal modelled the parser every driver uses, and the next place was as open as the first. The correction that removes the class is to have one reading and hand the driver its result, which is what a second reader of the same text cannot contradict.

The fold merged unread for a plainer reason. A pull request's reviews end, the last fold answers them, and nothing reads the fold. Twelve pull requests of that milestone merged so.

## Mechanisms

Built in this PR:

- One reader of a server URL in core, `readServerUrl` in `packages/core/src/store-url.ts`: the scheme, `//`, the user name and password, the host, the port, the path and a closed set of query members, each decoded once, and a refusal that is one of its own sentences. Rung 3: 19 mutations, each caught by a row of its cases.
- Each store package's `readStoreUrl`, which answers a refusal or a reading: the scheme, the target, a file path where there is one, and a function that opens the store. The PostgreSQL and MySQL drivers are handed a configuration built from the parts read. The libSQL client is handed a URL rebuilt from them. Rung 3 inside a store: 6 mutations for PostgreSQL, 6 for MySQL and 15 for libSQL.
- The CLI's opener takes a reading and no URL, and the CLI's own reading of a URL is deleted: its target, its scheme table, its end of the host, its refusal of an `@` and its model of the file path. Rung 1 for the CLI: a reading holds no text to read again.
- The sweep, `packages/cli/test/store-url-sweep.test.ts`: a marked secret in every position of a URL, on every scheme the CLI opens, through a read and two writes, in process and on a sample as a child process. It holds that the URL is taken or refused as the rule says, that no four characters of the secret print in a row in any stream, and that every connection a command asks for goes to the host `--target` names. Rung 3, with 4 mutations.
- The walk case that every command that opens a store takes `--reveal`, and two cases of `migrate`, in `packages/cli/test/redaction.test.ts` and `packages/cli/test/migrate.test.ts`. Rung 3.
- The registry holds 1584 mutations where main held 1528: sixty-two added and six retired with the CLI's reading. Three more were aimed at the cases that hold their property now.

Deferred (recorded in BUILD.md):

- The fuzz that compares the libSQL store's reading to its client's reading of the rebuilt URL is not committed. It needs the client's inner package as a direct dependency of the tests. The trigger is a release of the libSQL client that this repository takes, or a libSQL URL found read two ways.
- The sweep's names of query members are a list written by hand. Names read from each driver's own list of options would close the second row of the audit. The trigger is a driver's release that this repository takes, or a member found that a store reads and the sweep does not write.
- A test server that takes a password, so that a case can connect with a credential and read what prints after. It is an option of the read-only CLI's entry already, and its trigger stands there.
- A case that follows each refusal's advice and holds that the URL it gives is taken. The trigger is a refusal found whose advice is refused.
- A case for each catch that reads `--reveal`, `selftest`'s first. The trigger is a change to that catch, or a command that gains a catch of its own.

## What this round still would not catch

- The libSQL client reading the rebuilt URL another way than the store read the first. Nothing committed compares them.
- Anything that prints after a store answers. No test connects with a credential.
- A store's reader that hands the driver another host for a value of a member no case writes, as the audit's first row does.
- A second read of the text inside a store package, for a member name that is not on the sweep's list.
- A refusal that quotes the URL at a length the sweep does not write.
- A catch of a command's own that drops `--reveal`, in any command but `migrate`.
- What a driver takes from the environment and not from the URL. The PostgreSQL driver reads a user, a password, a database and a TLS mode from the environment when the URL leaves them out, and the reading says nothing of them.
- A store opened from a configuration object and not from a URL, outside the CLI. The stores read a URL inside such an object by the same reader, and the object's own fields win over it.
- Advice in a refusal that is false.
- A note of one dialect that says another thing than DESIGN.md.
- A defect in this change. No review has read it, as no review had read the fold it answers.
