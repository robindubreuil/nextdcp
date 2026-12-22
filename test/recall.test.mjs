import assert from "node:assert/strict"
import test from "node:test"
import { address, episodeMap, EPISODE_LINES, formatCall, formatGraduated, formatMiss, formatPointers, formatRow, formatTranscript, identifiersOf, words, incidentalOf, FULL_LINES, LAYERS, lineExcerpt, MAX_SEARCH_HITS, pageLeads, paginate, parseTarget, POINTER_LINES, scanFacts, pointers, recallPage, resolveHandle, search, SEARCH_PAGE_HITS, shortId, shownExcerpt, TAG_INPUT_CHARS, RECALL_ALL_CHARS, RECALL_PAGE_CHARS, THINKING_BOOST, thinkingDocument } from "../src/recall.ts"
import { formatCatalog } from "../src/catalog.ts"
import { recencyBoost } from "../src/time.ts"

test("graduated originals have stable provenance bytes and search pages fetch the matching text", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 })
  const note = { id: "P1", session: "ses_origin", end: 1_000, note: `${"filler ".repeat(855)} pageboundaryneedle ${"tail ".repeat(1_500)}` }
  const text = formatGraduated(note)
  const [hit] = search("pageboundaryneedle", [{ id: note.id, text }])
  assert.ok(hit)
  assert.match(paginate(text, hit.page).content, /pageboundaryneedle/)
  t.mock.timers.tick(86_400_000)
  assert.equal(formatGraduated(note), text, "relative age must not move any paginated content")
  assert.match(text, /Graduated session note P1 \(from session ses_origin\)/)
})

test("BM25 ranks matching archive and live documents and breaks ties deterministically", () => {
  const documents = [
    { id: "E2", text: "banana grape" },
    { id: "E1", text: "banana apple" },
    { id: "call-live", text: "banana banana banana apple apple" },
    { id: "unrelated", text: "pear" },
  ]
  const hits = search("banana", documents)
  assert.deepEqual(hits.map((hit) => hit.id), ["call-live", "E1", "E2"])
  assert.ok(hits[0].score > hits[1].score)
  assert.equal(hits[1].score, hits[2].score)
  assert.equal(hits[0].snippet, documents[2].text)
  assert.deepEqual(search("banana", documents, 1).map((hit) => hit.id), ["call-live"])
  assert.deepEqual(search("???", documents), [])
  assert.deepEqual(search("missing", documents), [])
  assert.throws(() => search("banana", documents, 0), /positive/)
})

test("focused recall ranks small passages, not an entire long document or its first matching word", () => {
  const text = "needle " + "noise ".repeat(2_000) + "The exact needle error was fixed in src/working.ts; do not retry the old patch. " + "noise ".repeat(2_000)
  const hits = search("needle error working", [{ id: "E1", text }])
  assert.match(hits[0].snippet, /exact needle error was fixed in src\/working.ts; do not retry/)
  assert.ok(hits[0].snippet.length <= 902)
  assert.ok(hits[0].page > 1)
  const allText = paginate(text, hits[0].page).content
  assert.match(allText, /exact needle error/)
})

test("identical evidence is deduplicated and archive-only search notes are explicitly labeled", () => {
  const hits = search("needle", [{ id: "E2", text: "same needle evidence" }, { id: "E1", text: "same needle evidence" }])
  assert.deepEqual(hits.map((hit) => hit.id), ["E1"])
  assert.deepEqual(hits[0].also, [{ id: "E2", page: 1 }])
  const [note] = search("selector", [{ id: "E3", text: "The raw transcript uses other words." }, { id: "E3#note", note: true, text: "Compaction model selector; src/picker.ts." }])
  assert.equal(note.note, true)
  assert.equal(note.id, "E3#note")
  assert.equal(note.page, 1)
  assert.match(note.snippet, /selector/)
})

test("repeated copies of one evidence region collapse into one hit with fetchable locations", () => {
  const core = "physics before consent: a grant must fit the window, so no approval is spent on a conversation that overflows anyway"
  const hits = search("physics consent grant window approval", [
    { id: "E5", text: `read output 525: 526: // ${core} 527: // tail with window budget notes` },
    { id: "E4", text: `edit input: ${core} plus a different tail about window sizes` },
    { id: "E1", text: "separate topic: window and grant sizing in recall budgets" },
  ])
  assert.equal(hits.length, 2)
  const group = hits.find((hit) => hit.also?.length)
  assert.ok(group, "the near-identical excerpts form one hit")
  assert.deepEqual([group.id, ...group.also.map((location) => location.id)].sort(), ["E4", "E5"])
  assert.deepEqual(group.also.map((location) => location.page), [1])
  assert.ok(hits.some((hit) => hit.id === "E1" && !hit.also), "distinct evidence survives untouched")
})

test("short identical match cores with distinct snippets stay separate hits", () => {
  const hits = search("needle", [{ id: "E1", text: "needle here in alpha context" }, { id: "E2", text: "needle there in beta context" }])
  assert.deepEqual(hits.map((hit) => hit.id), ["E1", "E2"])
  assert.ok(hits.every((hit) => !hit.also))
})

test("a stray term echo near one copy does not split the group", () => {
  const core = "physics before consent: a grant must fit the window, so no approval is spent on a conversation that overflows anyway"
  const filler = "neutral words repeat ".repeat(20)
  const hits = search("physics consent grant window approval", [
    { id: "E1", text: `${core} and a plain tail` },
    { id: "E2", text: `grant ${filler.slice(0, 400)} ${core} ${filler.slice(0, 250)} window` },
  ])
  assert.equal(hits.length, 1)
  assert.deepEqual([hits[0].id, ...hits[0].also.map((location) => location.id)].sort(), ["E1", "E2"])
})

test("a status line in many copies merges on its lead: one opening sentence, any advice after it", () => {
  // The checkpoint status line: the same 62-character opening, then advisory sentences that
  // differ per cut. Neither the snippet nor the matched core can tell these are one template.
  const opening = "Merged state: 3 lanes, 2 active, 7 constraints, about 900 tokens."
  const variants = ["Standing rules are re-sent; send only new ones. ", "Keep the answer short and name the files. ", "", "Admit nothing unproven. "]
  const hits = search("merged state", variants.map((advice, at) => ({ id: `E${at + 1}`, text: `cut ${at}: ${opening} ${advice}Tokens ${100 + at} fit below the ceiling, and the rest of this paragraph differs only where the advice did.` })))
  assert.equal(hits.length, 1)
  assert.deepEqual([hits[0].id, ...hits[0].also.map((location) => location.id)].sort(), ["E1", "E2", "E3", "E4"])
})

test("a lead is a full sentence or paragraph: a shared clause or reason keeps copies apart", () => {
  const hits = search("admitted", ["alpha", "beta"].map((reason, at) => ({ id: `E${at + 1}`, text: `cut ${at}: Not admitted: "${reason}". The rest of this status line repeats identically in every copy, far beyond the length at which a lead is capped or a body may merge.` })))
  assert.deepEqual(hits.map((hit) => hit.id), ["E1", "E2"], "a reason of one word is no shared lead")
  const clauses = search("done", ["first", "second"].map((word, at) => ({ id: `E${at + 1}`, text: `cut ${at}: Done. The ${word} edit failed and the remaining words of this sentence are otherwise the same in both documents, well past the shortest lead.` })))
  assert.deepEqual(clauses.map((hit) => hit.id), ["E1", "E2"], "a clause under TWIN_LEAD_MIN runs on to the end of its sentence")
})

test("a failed tool call merges per tool and error: an escaped blank line ends a lead like a real one", () => {
  const failure = (tool, provided, at) => ({ id: `call-${at}`, text: `Invalid arguments for tool "${tool}":\\n- path: Missing key\\n\\nArguments provided:\\n${provided}\\n\\nUpdate the arguments and call the tool again.` })
  const hits = search("invalid arguments", [failure("edit", "{}", 1), failure("edit", '{ "path": "a.ts" }', 2), failure("read", "{}", 3), { id: "call-4", text: 'Invalid arguments for tool "edit":\\n- oldString: Must differ from newString\\n\\nArguments provided:\\n{}\\n\\nUpdate the arguments and call the tool again.' }])
  assert.deepEqual(hits.map((hit) => [hit.id, hit.also?.map((location) => location.id) ?? []]), [["call-1", ["call-2"]], ["call-3", []], ["call-4", []]])
})

test("a shared lead merges only between pages that matched the same query identifiers", () => {
  const lead = " the literal is quoted with its page and episode, so a reader fetches the original evidence in one step."
  const hits = search("srv05-4 needle", [
    { id: "E1", text: `srv05-4 needle${lead} The first copy adds context of its own after the sentence ends here.` },
    { id: "E2", text: `srv05-4 needle${lead} A second copy says something else afterwards, and that is enough.` },
    { id: "E3", text: `needle${lead} The third copy lacks the identifier and stands as a hit of its own.` },
  ])
  // The shorter copy scores higher and stands for the family; which one stands is not the point.
  assert.deepEqual(hits.map((hit) => [hit.id, ...(hit.also ?? []).map((location) => location.id)].sort()).sort(), [["E1", "E2"], ["E3"]])
})

test("a brief line after the match never merges copies: it is distinct evidence under different inputs", () => {
  assert.deepEqual(search("needle", [
    { id: "E1", text: "The first context says nothing like the second one. needle with a short shared ending of a few words" },
    { id: "E2", text: "A second context, entirely otherwise worded. needle with a short shared ending of a few words" },
  ]).map((hit) => hit.id).sort(), ["E1", "E2"])
})

test("recall echoes are excluded from scoring while the original evidence still ranks", () => {
  const quoted = "needle quoted verbatim inside a recall result "
  const echo = quoted.repeat(20)
  const text = `${echo}${"plain context ".repeat(15)}genuine needle evidence lives here`
  const [hit] = search("needle", [{ id: "E1", text, echoes: [[0, echo.length]] }])
  assert.match(hit.snippet, /genuine needle evidence/)
  assert.doesNotMatch(hit.snippet, /quoted verbatim/, "the window centers on genuine content")
  assert.deepEqual(search("needle", [{ id: "E2", text: echo, echoes: [[0, echo.length]] }]), [], "an echo-only page never competes")
})

test("echo exclusion is score-deep only: hit pages stay aligned with fetchable text", () => {
  const echo = "noise ".repeat(1_200) // spans past the first 6k-char page
  const text = `${echo}genuine needle after the echo`
  const [hit] = search("needle", [{ id: "E1", text, echoes: [[0, echo.length]] }])
  assert.equal(hit.page, 2, "the match sits on page 2 of the unchanged text")
  assert.match(paginate(text, hit.page).content, /genuine needle/)
})

test("formatTranscript marks recall renderings as echoes, and only those", () => {
  const row = { id: "m1", type: "assistant", content: [
    { type: "text", text: "checking" },
    { type: "tool", name: "recall", state: { input: { query: "x" }, status: "completed", content: [{ type: "text", text: "Historical evidence, page 1\n- recall {\"id\":\"E1\",\"page\":1}: quoted core" }] } },
    { type: "tool", name: "read", state: { input: { path: "a.ts" }, status: "completed", content: [{ type: "text", text: "genuine file content" }] } },
  ] }
  const echoes = []
  const text = formatTranscript("E1", [{ id: "m1", text: JSON.stringify(row) }], { echoes })
  assert.equal(echoes.length, 1)
  const [start, end] = echoes[0]
  assert.match(text.slice(start, end), /^\[Tool recall /)
  assert.match(text.slice(start, end), /quoted core/)
  assert.doesNotMatch(text.slice(start, end), /genuine file content/)
  assert.match(text, /genuine file content/, "the rendering itself keeps every byte")
})

test("search is Unicode-normalized and snippets do not split surrogate pairs", () => {
  const documents = [
    { id: "E1", text: "A CAFÉ and the 東京 station" },
    { id: "E2", text: "x".repeat(999) + "😀" + "x".repeat(5) + " needle " + "y".repeat(1_000) },
  ]
  assert.deepEqual(search("cafe\u0301", documents).map((hit) => hit.id), ["E1"])
  assert.deepEqual(search("東京", documents).map((hit) => hit.id), ["E1"])
  const hit = search("needle", documents)[0]
  assert.equal(hit.id, "E2")
  assert.match(hit.snippet, /needle/)
  assert.ok(hit.snippet.startsWith("…") && hit.snippet.endsWith("…"))
  assert.ok(hit.snippet.isWellFormed())
})

// The regex lexer `words` replaced in 0.35.2, verbatim: the reference of the differential test below.
const referenceWords = (text) => {
  const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
  const found = []
  let start = -1, end = -1
  const flush = () => {
    if (start < 0) return
    const run = text.slice(start, end)
    if (!cjk.test(run)) { found.push({ text: run.normalize("NFKC").toLowerCase(), index: start, end }); return }
    const chars = Array.from(run)
    let index = start, latin = "", from = index
    for (let at = 0; at < chars.length; at++) {
      const char = chars[at]
      if (cjk.test(char)) {
        if (latin) { found.push({ text: latin.normalize("NFKC").toLowerCase(), index: from, end: index }); latin = "" }
        found.push({ text: char.normalize("NFKC"), index, end: index + char.length })
        if (chars[at + 1] && cjk.test(chars[at + 1])) found.push({ text: (char + chars[at + 1]).normalize("NFKC"), index, end: index + char.length + chars[at + 1].length })
      } else { if (!latin) from = index; latin += char }
      index += char.length
    }
    if (latin) found.push({ text: latin.normalize("NFKC").toLowerCase(), index: from, end: index })
  }
  for (const match of text.matchAll(/[\p{L}\p{M}\p{N}_]{1,1024}/gu)) {
    // A greedy match leaves no character of the class behind: only the bound makes two matches adjacent.
    if (match.index !== end) { flush(); start = match.index }
    end = match.index + match[0].length
  }
  flush()
  return found
}

test("a word after a lone surrogate is read: the scan steps one unit, two only before a low surrogate", () => {
  assert.deepEqual(words("\ud800foo"), [{ text: "foo", index: 1, end: 4 }])
  assert.deepEqual(words("\udc00foo"), [{ text: "foo", index: 1, end: 4 }])
  assert.deepEqual(words("\ud801\udc00foo"), [{ text: "\ud801\udc28foo", index: 0, end: 5 }], "an astral letter joins the run it precedes, lowercased")
  assert.deepEqual(words("x\ud800\udc00y"), [{ text: "x\ud800\udc00y", index: 0, end: 4 }], "so does an emoji inside one")
})

test("the scanning lexer reads exactly what the regex lexer it replaced read, on well-formed and ill-formed text alike", () => {
  let seed = 0x9e3779b9
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
  const pick = (pool) => pool[Math.floor(rnd() * pool.length)]
  const pools = {
    ascii: "abcXYZ019_- ",
    punct: "\"\u201c\u201d.,:/#\\|'()[]{}\u2014\u2013\u2192\u2713\u2502\u251c\u2514\u2022\u00b7\u2026\u00a0\u200d\ufeff",
    controls: "\u0000\u0001\u0008\u0009\u000a\u000d\u001f\u007f\u0085\u2028\u2029",
    cjk: "\u65e5\u672c\u8a9e\u6f22\u5b57\ud55c\uad6d\uc5b4\uac00\ud7a3\u3072\u3089\u304c\u306a\u30ab\u30bf\u30ab\u30ca\u304c\u30f6\u30fc\u3006\u30f1\ud840\udc00\ud870\udc00",
    marks: "\u0301\u0308\u20dd\u1ab0\u0345\ufe20",
    fullwidth: "\uff21\uff41\uff11\uff19\uff3f\uff03\uff25\uff76\uff9e\ufb01\u2160\u2460\u337f\u00b5\u00a8\u00b4\u00b8\u2126\u212a",
    letters: "\u00e9\u00c9\u00df\u0130\u0131\u03a9\u03c9\u0416\u044e\u0634\u0663\u0664\u0665\u2168\u00bd\u217b\ud800\udc00\ud800\udc28\ud801\udc00",
    lone: "\ud800\udbff\udc00\udfff",
  }
  const names = Object.keys(pools)
  const gen = (count, keys) => Array.from({ length: count }, () => pick(keys.flatMap((key) => [...pools[key]]))).join("")
  const cases = []
  for (let i = 0; i < 6_000; i++) cases.push(gen(1 + Math.floor(rnd() * 40), rnd() < 0.5 ? names : names.filter(() => rnd() < 0.6)))
  for (const text of cases.filter(() => rnd() < 0.15)) cases.push(text.replace("a", "\ud800"))
  // Runs at and past the 1024 bound, in every script class and on both sides of a bound piece.
  for (const n of [1022, 1023, 1024, 1025, 1026, 2047, 2048, 2049, 2050]) {
    cases.push("a".repeat(n), "a".repeat(n) + "b", "b" + "a".repeat(n), "a".repeat(n) + "\u0301" + "c", "\u00e9" + "a".repeat(n), "a".repeat(n) + "\u00e9", "a".repeat(n) + "\u2014" + "a".repeat(n))
    cases.push("\u65e5".repeat(n), "\u65e5".repeat(n) + "\u672c", "\ud840\udc00".repeat(n), "\ud840\udc00".repeat(n) + "a", "a" + "\ud840\udc00".repeat(n), "\u00e9".repeat(n), "\u0301".repeat(n))
    cases.push(("ab\u65e5\ud840\udc00").repeat(Math.ceil(n / 2)), ("x".repeat(1023) + "\u00e9").repeat(3), ("\u00e9" + "x".repeat(1023)).repeat(3), "x".repeat(1023) + "\ud800" + "x".repeat(5), "x".repeat(1023) + "\ud800\udc00x")
    cases.push("a".repeat(n) + "\ud800\udc00".repeat(3) + "a".repeat(n), "\ud800\udc00".repeat(300) + "a".repeat(n), "a".repeat(1020) + "\ud800\udc00".repeat(5) + "a".repeat(5))
  }
  for (const unit of [...pools.lone, ...pools.controls]) for (const k of [1, 1023, 1024, 1025]) cases.push("x".repeat(k - 1) + unit + "y".repeat(3) + unit + "\u65e5" + unit)
  const high = "\ud800", low = "\udc00"
  cases.push(high + "a", high + "\u00e9", high + "\u65e5", high + "ab", "x" + high + "y", high + "\ud801\udc00", high + "_", high + "0", high + "\u0301", low + "a", high + low + "a", high + " ", high, high + high + "a", "a" + high + "b", "\u0301" + high + "z")
  const shape = (lexed) => lexed.map((word) => [word.text, word.index, word.end])
  const first = cases.findIndex((text) => JSON.stringify(shape(words(text))) !== JSON.stringify(shape(referenceWords(text))))
  assert.equal(first, -1, `first difference on ${JSON.stringify(cases[first])}`)
})

/** One page as both scans read it: its word count, each term's count and each needle's
 *  first match. */
const pageShape = (needles, item) => JSON.stringify(item && [item.length, [...item.counts].sort(), Array.from({ length: needles.length }, (_, at) => item.found?.[at] && [item.found[at].index, item.found[at].end])])
// A plain scan, the reference of the differential test below: each page's words from the
// lexer, read as a scan reads them — their count, each term's, and each needle's first
// literal match outside the echoes.
const referenceScan = (terms, needles, documents) => {
  const pages = new Map()
  const boundsOf = (text) => { const bounds = [0]; for (let page = 1; ; page++) { const { content, nextPage } = paginate(text, page); bounds.push(bounds.at(-1) + content.length); if (!nextPage) return bounds } }
  const normalized = (value) => value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ")
  for (const { id, text, echoes = [] } of documents) {
    const bounds = boundsOf(text), pageOf = (index) => bounds.findIndex((bound) => bound > index)
    const inside = (index) => echoes.some(([from, to]) => index >= from && index < to)
    const page = (index) => { const key = `${id}:${pageOf(index)}`; return pages.get(key) ?? pages.set(key, { length: 0, counts: new Map(), found: Array(needles.length) }).get(key) }
    const all = words(text)
    for (const word of all) {
      const item = page(word.index)
      if (inside(word.index)) continue
      item.length++
      if (terms.includes(word.text)) item.counts.set(word.text, (item.counts.get(word.text) ?? 0) + 1)
    }
    const taken = all.filter((word) => !inside(word.index))
    for (const [at, needle] of needles.entries()) for (let one = 0; one + needle.terms.length <= taken.length; one++) {
      if (!needle.terms.every((term, k) => taken[one + k].text === term)) continue
      const first = taken[one], last = taken[one + needle.terms.length - 1], item = page(first.index)
      // No needle spans pages: a fetched page shows only what its hit names.
      if (item.found[at] === undefined && pageOf(last.index) === pageOf(first.index) && normalized(text.slice(first.index, last.end)) === needle.text && !echoes.some(([from, to]) => from < last.end && to > first.index)) item.found[at] = { index: first.index, end: last.end }
    }
  }
  return [...pages].filter(([, item]) => item.counts.size).sort(([a], [b]) => a < b ? -1 : 1)
}
/** The pages a scan of `documents` for `query` reads, by `id:page`, after they are found
 *  to read exactly what the plain scan reads. */
const agree = (query, documents) => {
  const facts = scanFacts(query, documents)
  const read = new Map(facts.corpus.map((item) => [`${item.id}:${item.page}`, item]))
  const asRead = (pages) => [...pages].map(([key, item]) => `${key} ${pageShape(facts.needles, item)}`).sort()
  assert.deepEqual(asRead(read), asRead(referenceScan(facts.terms, facts.needles, documents)), `query ${JSON.stringify(query)}`)
  return read
}

test("the single pass reads exactly what a plain scan of each page's words reads, whatever the case, script, echoes and page bounds", () => {
  let seed = 0x2545f491
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
  const pick = (pool) => pool[Math.floor(rnd() * pool.length)]
  const words_ = ["storage", "Index", "RECALL_PAGE_CHARS", "HTTPServer", "café", "日本語", "x", "gamma-7", "tail_word", "ab", "UNIQUE_BOUNDARY_MARKER", "naïve", "Ⅻ", "storageIndex", "東京", "x_1"]
  const noise = ["abcXYZ019_- ", "\"\u201c\u201d.,:/#\\|'()[]{}\u2014\u2192✓\u200d\ufeff", "\u65e5\u672c\u8a9e\u6f22\u5b57\ud55c\uad6d\uc5b4\uac00\ud7a3\u3072\u3089", "\u0301\u0308\u20dd", "\uff21\uff41\uff11\uff3f\uff76\uff9e", "\u00e9\u00c9\u00df\u0130\u0131\u03a9\u0416\u0634\u0663", "\ud800\udc00\ud800\udc28\ud801\udc00", "\ud800\udbff\udc00\udfff", "\u0000\t\n\r\u001f\u007f\u0085\u2028"]
  // The same word in capitals, in lower case, letter by letter in either, or as typed; a
  // decoy opening with a query word's first letters; and noise from every script class.
  const cased = (word) => {
    if (rnd() < 0.2) return word.toUpperCase()
    if (rnd() < 0.2) return word.toLowerCase()
    return rnd() < 0.3 ? [...word].map((one) => rnd() < 0.5 ? one.toUpperCase() : one).join("") : word
  }
  const piece = () => {
    const roll = rnd()
    if (roll < 0.45) return cased(pick(words_))
    if (roll < 0.55) return cased(pick(words_).slice(0, 2)) + pick(["q", "zz", "x9", "é"])
    if (roll < 0.58) return "q".repeat(1018 + Math.floor(rnd() * 12))
    return Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => pick([...pick(noise)])).join("")
  }
  const echoesOf = (text) => {
    const echoes = []
    for (let at = 0; at + 2 < text.length && rnd() < 0.6;) { const end = at + 1 + Math.floor(rnd() * 30); echoes.push([at, end]); at = end + Math.floor(rnd() * 80) }
    return echoes
  }
  for (let round = 0; round < 300; round++) {
    const query = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => rnd() < 0.2 ? `"${pick(words_)} ${pick(words_)}"` : cased(pick(words_))).join(" ")
    const documents = Array.from({ length: 1 + Math.floor(rnd() * 3) }, (_, at) => {
      let text = Array.from({ length: Math.floor(rnd() * (round % 3 ? 60 : 900)) }, piece).join(rnd() < 0.2 ? "" : " ")
      // A pair, a lone unit or a letter astride the first page bound.
      for (const bound of [5_999, 6_000]) if (rnd() < 0.25 && text.length > bound + 2) text = text.slice(0, bound) + pick(["\ud840\udc00", "\ud800", "\udc00", "x"]) + text.slice(bound)
      return { id: `E${at + 1}`, text, echoes: echoesOf(text) }
    })
    const facts = scanFacts(query, documents)
    const read = new Map(facts.corpus.map((item) => [`${item.id}:${item.page}`, item]))
    const expected = referenceScan(facts.terms, facts.needles, documents)
    const differs = ([key, item]) => !read.has(key) || pageShape(facts.needles, read.get(key)) !== pageShape(facts.needles, item)
    const [key, item] = expected.find(differs) ?? []
    const extra = [...read].find(([key]) => !expected.some(([other]) => other === key))
    assert.ok(!extra, `round ${round}, query ${JSON.stringify(query)}: page ${extra?.[0]} read, with ${pageShape(facts.needles, extra?.[1])}`)
    assert.equal(key, undefined, `round ${round}, query ${JSON.stringify(query)}: page ${key} read ${pageShape(facts.needles, read.get(key))}, plain scan ${pageShape(facts.needles, item)}`)
  }
})

test("a run in capitals arms as its lower-case twin does, so a page is read the same whatever its case", () => {
  const upper = "The HTTPServer binds UNIQUE_BOUNDARY_MARKER before SHC and ab"
  const twin = upper.toLowerCase()
  const read = (query, text) => { const [hit] = search(query, [{ id: "E1", text }]); return hit && [hit.page, hit.score, hit.identifiers, hit.snippet.toLowerCase()] }
  for (const query of ["httpserver", "HTTPSERVER", "HttpServer binds", "UNIQUE_BOUNDARY_MARKER shc", "Ab SHC"]) {
    assert.ok(read(query, twin), `query ${JSON.stringify(query)} hits`)
    assert.deepEqual(read(query, upper), read(query, twin), `query ${JSON.stringify(query)}`)
  }
})

test("a word that opens before a page bound and ends past it is the page's it opens on", () => {
  const text = "x ".repeat(2_999) + " storage"   // "storage" opens at 5_999 and ends at 6_006
  const facts = scanFacts("storage", [{ id: "E1", text }])
  assert.deepEqual([facts.pages, facts.total, facts.corpus.map((item) => [item.page, item.length, [...item.counts]])], [2, 3_000, [[1, 3_000, [["storage", 1]]]]])
  assert.deepEqual(search("storage", [{ id: "E1", text }]).map((hit) => hit.page), [1])
  agree("storage", [{ id: "E1", text }])
})

test("a phrase that opens on one page and completes on the next is held by neither: a fetched page shows what its hit names", () => {
  const text = "x ".repeat(2_996) + "storage scan limit"   // "storage" opens at 5_992, "scan" at 6_000
  const { corpus } = scanFacts('"storage scan"', [{ id: "E1", text }, { id: "E2", text: "storage scan limit" }])
  assert.deepEqual(corpus.map((item) => [item.id, item.page, item.found]), [["E1", 1, undefined], ["E1", 2, undefined], ["E2", 1, [{ index: 0, end: 12 }]]])
  assert.deepEqual(corpus.map((item) => [item.page, [...item.counts]]), [[1, [["storage", 1]]], [2, [["scan", 1]]], [1, [["storage", 1], ["scan", 1]]]])
})

test("a phrase is not held across an echo, whether the echo takes a word of it or only the gap between its words", () => {
  const text = "tail scan limit end", read = (echoes) => scanFacts('"scan limit"', [{ id: "E1", text, echoes }]).corpus.map((item) => item.found)
  assert.deepEqual(read([]), [[{ index: 5, end: 15 }]], "held where nothing is echoed")
  assert.deepEqual(read([[6, 12]]), [undefined], "\"limit\" lies in the echo: the phrase never completes")
  assert.deepEqual(read([[9, 10]]), [undefined], "the gap alone is echoed: both words are taken and the phrase is still not held")
  agree('"scan limit"', [{ id: "E1", text, echoes: [[6, 12]] }, { id: "E2", text, echoes: [[9, 10]] }])
})

test("a pointer names the page a word opens on, never one it runs into", () => {
  // "STRADDLING_NAME" opens at 11_992, on page 2, and ends at 12_007, on page 3; "BOTH_NAME"
  // stands on the first and the last page; "LAST_NAME" runs to the text's end, 7 units short of a fourth page.
  const corpus = [{ id: "E1", text: "BOTH_NAME " + "x ".repeat(2_995) + "x ".repeat(2_996) + "STRADDLING_NAME " + "x ".repeat(2_990) + "BOTH_NAME LAST_NAME" }]
  const query = "BOTH_NAME STRADDLING_NAME LAST_NAME NOWHERE_NAME"
  const byPage = (asked) => [1, 2, 3].map((page) => search(asked, corpus, MAX_SEARCH_HITS, "full").find((hit) => hit.page === page))
  const [first, second, third] = byPage(query)
  assert.deepEqual([first, second, third].map((hit) => hit.identifiers), [["BOTH_NAME"], ["STRADDLING_NAME"], ["BOTH_NAME", "LAST_NAME"]])
  const read = (asked, hits, ranked) => { const found = pointers(asked, corpus, "full", hits, ranked); return { places: found.places.map((place) => [place.identifiers, place.target]), absent: found.absent } }
  // Page 3 ranks first, but holds neither word that runs into it; page 2 is shown, so the
  // first page's identifier is placed by its own scan, from the text's start.
  assert.deepEqual(read(query, [first], [third, second, first]), { places: [[["STRADDLING_NAME"], "E1 page 2"], [["LAST_NAME"], "E1 page 3"]], absent: ["NOWHERE_NAME"] })
  assert.deepEqual(read(query, [third], [third, second, first]), { places: [[["STRADDLING_NAME"], "E1 page 2"]], absent: ["NOWHERE_NAME"] })
  const [one, two] = byPage("BOTH_NAME STRADDLING_NAME")
  assert.deepEqual(read("BOTH_NAME STRADDLING_NAME", [two], [one, two]), { places: [[["BOTH_NAME"], "E1 page 1"]], absent: [] })
})

test("an astral run longer than one regex match stays one word", () => {
  const text = "\u{1d400}".repeat(1_100)   // one run of 1_100 letters, 2_200 units
  assert.deepEqual(words(text), [{ text: "a".repeat(1_100), index: 0, end: 2_200 }])
  const facts = scanFacts(text, [{ id: "E1", text }])
  assert.deepEqual([facts.pages, facts.total, facts.corpus.map((item) => [item.page, item.length, [...item.counts].map(([term, count]) => [term.length, count])])], [1, 1, [[1, 1, [[1_100, 1]]]]])
})

test("a page's scan reads a word whole across its window's edge: an astral run, a lone surrogate or a pair astride the edge", () => {
  const bold = "\u{1d400}", edge = "x ".repeat(2_999) + " "   // 5_999 units: the next word opens one unit before the page bound
  // 1_024 characters, the most one identifier holds; it opens at 5_998, on page 1, and ends at
  // 8_045: past the edge of page 1's window at 7_024, so the window doubles to read it whole.
  const astral = bold.repeat(1_023) + "7"
  const documents = [
    { id: "P1", text: "HEAD_NAME " + "x ".repeat(2_994) + astral },
    { id: "Q1", text: edge + "z".repeat(1_025) + "\ud800" + "AFTER_LONE" },   // a lone surrogate at 7_024, the first unit past the edge
    // A letter astride the edge at 7_023; a lone surrogate on page 3's bound at 12_000; an
    // emoji astride page 3's window edge at 19_023; the last word runs to the text's end.
    { id: "R1", text: edge + "y".repeat(1_024) + bold + " EDGE_NAME " + "x ".repeat(2_482) + "\ud800BOUND_LONE " + "x ".repeat(2_993) + " " + "w".repeat(1_024) + "\u{1f600}" + "EMOJI_NAME LAST_NAME" },
  ]
  // Shown is what a line renders: a listed page's line shows the words it holds.
  const shown = (id, ...pages) => pages.map(([page, snippet = ""]) => ({ id, page, score: 1, snippet }))
  const read = (query, hits) => { const found = pointers(query, documents, "full", hits); return [found.places.map((place) => [place.identifiers, place.target]), found.absent] }
  // Shown page 2 of P1 holds nothing: the run it runs into is read from its pair's start and dropped by offset.
  assert.deepEqual(read("HEAD_NAME " + astral, shown("P1", [2])), [[[["HEAD_NAME", astral], "P1 page 1"]], []])
  assert.deepEqual(read("AFTER_LONE", shown("Q1", [1])), [[[["AFTER_LONE"], "Q1 page 2"]], []])
  assert.deepEqual(read("EDGE_NAME BOUND_LONE EMOJI_NAME LAST_NAME", shown("R1", [1], [3, "BOUND_LONE"])), [[[["EDGE_NAME"], "R1 page 2"], [["EMOJI_NAME", "LAST_NAME"], "R1 page 4"]], []])
})

test("snippets cut on word boundaries and never open or close on a word fragment", () => {
  const text = "aaaaaa ".repeat(36) + "needle " + "bbbbbb ".repeat(120)
  const [hit] = search("needle", [{ id: "E1", text }])
  assert.ok(hit, "the match is found")
  const words = hit.snippet.replace(/^…|…$/gu, "").split(" ")
  assert.ok(words.every((word) => ["aaaaaa", "needle", "bbbbbb"].includes(word)), `no fragment in ${hit.snippet}`)
  assert.equal(words[0], "aaaaaa", "the snippet opens at a word start")
  assert.equal(words.at(-1), "bbbbbb", "the snippet closes at a word end")
  assert.equal(words.filter((word) => word === "needle").length, 1)
  assert.ok(hit.snippet.startsWith("…") && hit.snippet.endsWith("…"), "both ends show the text is truncated")
})

test("a match inside a run without whitespace — a minified blob — is never cut out of its own excerpt", () => {
  const blob = (around) => "lead ".repeat(40) + '{"k' + "9".repeat(200) + '":' + '"vvvvvvvvvv",'.repeat(30) + around + '"vvvvvvvvvv",'.repeat(120) + '"end":1}'
  const core = (text) => { const [hit] = search("needle", [{ id: "E1", text }]); return hit.snippet.replace(/^…|…$/gu, "").slice(...hit.match) }
  assert.equal(core(blob('"last":"needle","tail":"')), "needle", "a blob before and after the match")
  assert.equal(core("plain words here and there ".repeat(20) + '"first":"needle",' + '"vvvvvvvvvv",'.repeat(120)), "needle", "the match runs into a blob")
  assert.equal(core(blob('"last":"needle','tail":"')), "needle", "a phrase inside a blob")
  const [hit] = search("needle", [{ id: "E1", text: blob('"last":"needle","tail":"') }])
  // With no word boundary to cut at, a window keeps its lead inside the run and still holds the match.
  const brief = lineExcerpt(hit, 7)
  assert.ok(brief.includes("needle") && brief.endsWith("needle…"), brief)
  assert.ok(brief.length <= 2 + 60 + "needle".length, `a window inside a blob opens no wider than its lead: ${brief}`)
})

test("a hit line's width follows its rank: two whole excerpts, four a sentence around the match, the rest the match in its opening", () => {
  const tag = (name, at) => `${name}${String(at).padStart(3, "0")}`, unit = (name) => Array.from({ length: 150 }, (_, at) => tag(name, at)).join(" ")
  const [hit] = search("needle", [{ id: "E1", text: `open ${unit("pre")} needle ${unit("post")} close` }])
  const known = new Set(["open", "needle", "close", ...["pre", "post"].flatMap((name) => Array.from({ length: 150 }, (_, at) => tag(name, at)))])
  const lines = Array.from({ length: 10 }, (_, at) => lineExcerpt(hit, at + 1))
  assert.deepEqual(lines.slice(0, 2), [hit.snippet, hit.snippet], "the first two lines keep the whole excerpt")
  assert.deepEqual(lines.slice(2, 6).map((line) => line.split(" ").indexOf("needle")), [14, 14, 14, 14], "a medium line opens about a hundred characters before the match")
  assert.deepEqual(lines.slice(6).map((line) => line.split(" ").indexOf("needle")), [8, 8, 8, 8], "a brief line about sixty")
  assert.ok(lines.slice(2, 6).every((line) => line.length <= 302), `a medium line stays inside its window: ${lines.slice(2, 6).map((line) => line.length)}`)
  assert.ok(lines.slice(6).every((line) => line.length <= 202), `a brief line stays inside its window: ${lines.slice(6).map((line) => line.length)}`)
  for (const line of lines.slice(2)) {
    assert.ok(line.startsWith("…") && line.endsWith("…"), `a window says what it cuts: ${line}`)
    assert.ok(line.split(" ").every((word) => known.has(word.replace(/^…|…$/gu, ""))), `a window never opens or closes on a word fragment: ${line}`)
  }
})

test("a window holds the whole match, however long: an identifier longer than the window is never cut", () => {
  const long = "L".repeat(420) + "9", unit = Array.from({ length: 150 }, (_, at) => `pre${String(at).padStart(3, "0")}`).join(" ")
  const [hit] = search(long, [{ id: "E1", text: `open ${unit} ${long} ${unit} close` }])
  for (const rank of [1, 3, 7, 40]) {
    const line = lineExcerpt(hit, rank)
    assert.ok(line.includes(long), `rank ${rank} shows the whole identifier: ${line.length} characters`)
  }
  assert.ok(lineExcerpt(hit, 7).endsWith(`${long}…`), "a brief line ends where the identifier does")
  assert.ok(lineExcerpt(hit, 7).length < 60 + long.length + 2, "and opens no wider for it")
})

test("a window's match offsets hold under collapsed whitespace and a trimmed lead", () => {
  const text = "xxxx" + Array.from({ length: 300 }, () => "pre").join("\n\n") + "\n\nneedle\n\t\t" + Array.from({ length: 300 }, () => "post").join("\n\n")
  const [hit] = search("needle", [{ id: "E1", text }])
  const stored = hit.snippet.slice(1, -1)
  assert.doesNotMatch(stored, /[\n\t]/u, "the excerpt collapses whitespace")
  assert.equal(stored.slice(...hit.match), "needle", "the match spans the collapsed excerpt")
  for (const rank of [3, 6, 7, 10]) {
    const line = lineExcerpt(hit, rank)
    assert.equal(line.slice(1, -1).includes("needle"), true, `rank ${rank} shows the match`)
    assert.match(line, /^…pre pre /u, `rank ${rank} opens at a word start`)
  }
})

test("a short excerpt is shown whole at every rank", () => {
  const [hit] = search("needle", [{ id: "E1", text: "a short line with needle inside" }])
  assert.deepEqual(Array.from({ length: 12 }, (_, at) => lineExcerpt(hit, at + 1)), Array(12).fill(hit.snippet))
})

test("shownExcerpt: a result that fits on a page of full lines keeps them; past that, width follows rank", () => {
  const unit = (name) => Array.from({ length: 150 }, (_, on) => `${name}${String(on).padStart(3, "0")}`).join(" ")
  // The bodies differ in letters, not digits: copies that differ in digits alone merge into one hit.
  const docs = Array.from({ length: 8 }, (_, at) => { const letter = String.fromCharCode(97 + at); return { id: `E${at + 1}`, text: `open ${unit(`p${letter}`)} needle ${unit(`q${letter}`)} close` } })
  const hits = search("needle", docs)
  assert.equal(hits.length, 8)
  assert.deepEqual(hits.slice(0, FULL_LINES).map((_, at) => shownExcerpt(hits.slice(0, FULL_LINES), at)), hits.slice(0, FULL_LINES).map((hit) => hit.snippet), `${FULL_LINES} hits or fewer keep whole lines`)
  assert.deepEqual([0, 1].map((at) => shownExcerpt(hits, at)), hits.slice(0, 2).map((hit) => hit.snippet))
  assert.deepEqual([2, 5].map((at) => shownExcerpt(hits, at).length <= 302), [true, true], "the middle ranks show a sentence")
  assert.deepEqual([6, 7].map((at) => shownExcerpt(hits, at).length <= 202), [true, true], "the rest show the opening")
})

test("an identifier a listed page holds outside its line's window still gets its pointer, to that page", () => {
  const query = "gamma-1 beta-2", dual = { id: "E1", text: `gamma-1 ${"filler ".repeat(100)}beta-2 done`, layer: "conversation" }
  const others = ["first", "second", "third", "fourth"].map((word, at) => ({ id: `E${at + 2}`, text: `gamma-1 ${word} remark`, layer: "conversation" }))
  const corpus = [dual, ...others]
  // The page holding both ranks fifth, where its line is a window on the match alone.
  const hits = [...search(query, others, Number.MAX_SAFE_INTEGER, "conversation"), ...search(query, [dual], Number.MAX_SAFE_INTEGER, "conversation")]
  assert.equal(hits.length, 5)
  assert.equal(shownExcerpt(hits, 4).includes("beta-2"), false)
  const found = pointers(query, corpus, "conversation", hits)
  assert.deepEqual(found.places.map((place) => [place.identifiers, place.target, place.below]), [[["beta-2"], "E1 page 1", false]])
  assert.match(formatPointers(found), /^- "beta-2" in the conversation — recall id=E1 page 1: …(filler )+beta-2 done$/u)
  // Ranked first, its whole excerpt shows both identifiers: the trailer is silent.
  assert.deepEqual(pointers(query, corpus, "conversation", search(query, corpus, MAX_SEARCH_HITS, "conversation")), none)
})

test("~1.5k-token pages preserve every character and have explicit continuation", () => {
  const text = "a".repeat(RECALL_PAGE_CHARS - 1) + "😀" + "b".repeat(RECALL_PAGE_CHARS) + "𝄞" + "z"
  const first = paginate(text)
  assert.equal(first.page, 1)
  assert.equal(first.pages, 3)
  assert.equal(first.nextPage, 2)
  const pages = Array.from({ length: first.pages }, (_, index) => paginate(text, index + 1))
  assert.equal(pages.map((item) => item.content).join(""), text)
  assert.ok(pages.every((item) => item.content.isWellFormed()))
  assert.equal(pages.at(-1).nextPage, undefined)
  assert.deepEqual(paginate(""), { content: "", page: 1, pages: 1 })
  assert.deepEqual([paginate("x😀y", 1, 2).content, paginate("x😀y", 2, 2).content, paginate("x😀y", 3, 2).content], ["x", "😀", "y"])
  assert.throws(() => paginate(text, 0), /Invalid/)
  assert.throws(() => paginate(text, 4), /between 1 and 3/)
  assert.throws(() => paginate(text, 1, 1), /Invalid/)
})

test("id recall without page returns the whole original in one call", () => {
  const small = "a".repeat(RECALL_PAGE_CHARS * 3)
  const whole = recallPage("call-1", small)
  assert.match(whole, /^recall id=call-1 \(whole output\)\n/)
  assert.ok(whole.endsWith(small))
  const big = "b".repeat(RECALL_PAGE_CHARS * 7) + "😀 tail"
  const head = recallPage("call-2", big)
  const body = head.slice(head.indexOf("\n") + 1)
  assert.match(head, /^recall id=call-2 \(whole output too large: first 30000 of 42007 characters; use a query to locate the relevant page first, or continue at page 6\)\n/)
  assert.equal(body, big.slice(0, RECALL_ALL_CHARS))
  const rest = Array.from({ length: 3 }, (_, index) => paginate(big, index + 6).content).join("")
  assert.equal(body + rest, big)
  assert.equal(recallPage("empty", ""), "recall id=empty (whole output)\n")
  const files = []
  const text = formatCall({ id: "call-3", name: "read", input: {}, result: { type: "content", value: [{ type: "text", text: "x ".repeat(3_500) }, { type: "file", uri: "file:///x", mime: "image/png" }] } }, files)
  const withFile = recallPage("call-3", text, undefined, files)
  assert.ok(Array.isArray(withFile), "attachment labels come with their native file")
  assert.deepEqual(withFile.slice(1).map((file) => file.uri), ["file:///x"])
})

test("a page map names each block's opening line with its page range, and what the pages inside blocks hold", () => {
  const W = 40, page = (piece) => { assert.equal(piece.length, W, JSON.stringify(piece)); return piece }
  const lead = "same lead " + "y".repeat(28)
  const text = [
    page("Episode E9: raw transcript\n[User]: hi\n[T"), // the head, a user row, a call that opens on this page
    page("ool bash cat]:\ncat output a\ncat output b"), // inside the call: a line starts on it
    page(`\n${lead}\n`),
    page(`${lead}\n\n`), // the same first line as the page before: one range
    page("[Tool bash ls]:\nls output\n" + " ".repeat(14)), // a call that runs on over the blank page and the long line
    page("\n".repeat(40)), // blank
    "z".repeat(200), // one long line over five pages, running into the next page's first marker
    page("[User]: the log said:\n[Tool fake cmd]:\n\n"), // a marker inside a line is no opening; one at a line start is, quoted or not
    "[Tool bash pwd]:\n/robin\n",
  ].join("")
  assert.equal(text.length, 12 * W + 24)
  assert.deepEqual(pageLeads(text, W), [
    "1 [User]: hi | 1–4 [Tool bash cat]:",
    "  2 … cat output a",
    `  3–4 … ${lead}`,
    "5–12 [Tool bash ls]:",
    "  6 … (blank)",
    `  7 … ${"z".repeat(40)}`,
    "  8–11 … (one long line continues)",
    "12 [Tool fake cmd]:",
    "13 [Tool bash pwd]:",
  ])
  const row = "[Tool " + "a".repeat(32) + "]\n"
  const hundred = pageLeads(row.repeat(100), W)
  assert.equal(hundred.length, 34, "over 40 lines every third stays, and the last")
  assert.deepEqual([hundred[0], hundred[1], hundred.at(-1)], [`1 ${row.trim()}`, `4 ${row.trim()}`, `100 ${row.trim()}`])
  const long = "[Tool " + "c".repeat(150), cut = long.slice(0, 120) + "…"
  assert.deepEqual(pageLeads([long, long, long].join("\n") + "\n", 400), [("1 " + [cut, cut, "1–2 " + cut].join(" | ")).slice(0, 300) + "…", "  2 … (no line starts here)"], "an opening line clips at 120 characters, a map line at 300")
})

test("an episode too long for one call answers with its archive note and a page map, not its head", () => {
  const text = "Episode E9: raw transcript\n[User]: hi\n" + "payload ".repeat(5_000)
  const note = { id: "E9", entry: "E9 — a title\nthe note's body" }
  const overview = recallPage("E9", text, undefined, [], note)
  assert.equal(overview, `recall id=E9 (whole output too large: ${text.length} characters in 7 pages; overview: the archive note, then a page map)
Archive note for E9 — the catalog entry, an archive note, not original evidence:
E9 — a title
the note's body
Pages (one line per page: a block's opening line, clipped, with its page range when it runs on; \`  n …\` a page inside a longer block — then the first line starting on it, or \`(blank)\`, \`(no line starts here)\` or \`(one long line continues)\`):
1–7 [User]: hi
  2–7 … (one long line continues)
Fetch pages: recall id=E9 page <n> (7 is the last), or page <n>-<m> for up to 5 pages in one call; or narrow: recall id=E9 query="<keywords or an exact identifier>".`)
  const layered = recallPage("E9 layer full", text, undefined, [], note)
  assert.match(layered, /^recall id=E9 layer full \(whole output too large: /)
  assert.match(layered, /\nFetch pages: recall id=E9 layer full page <n> \(7 is the last\), or page <n>-<m> for up to 5 pages in one call; or narrow: recall episode=E9 layer full query="<keywords or an exact identifier>"\.$/)
  const long = "\n" + recallPage("E9", text, undefined, [], { id: "E9", entry: "n".repeat(RECALL_PAGE_CHARS + 10) })
  assert.match(long, new RegExp(`\\nArchive note for E9 — the catalog entry, an archive note, not original evidence; the rest: recall id=catalog E9 page 2:\\nn{${RECALL_PAGE_CHARS}}\\nPages \\(one line per page: `), "an entry longer than a page is cut at its first page and points to the rest")
  const longer = recallPage("E9", text, undefined, [], { id: "E9", entry: "n".repeat(RECALL_PAGE_CHARS * 2 + 10) })
  assert.match(longer, /; the rest: recall id=catalog E9 page 2-3:\nn{6000}\n/, "a rest of more than one page is pointed at as a range")
  assert.deepEqual(parseTarget("catalog E9 page 2-3").page, [2, 3], "the address the note renders parses back")
  const five = "b".repeat(RECALL_PAGE_CHARS * 5)
  for (const extra of [undefined, note]) assert.equal(recallPage("E9", five, undefined, [], extra), `recall id=E9 (whole output)\n${five}`, "five pages fit in one call, with or without an archive note")
  assert.match(recallPage("E9", text, 6, [], note), /^recall id=E9 page 6 \(page 6 of 7; next page: 7\)\n/, "an explicit page still fetches the original")
})
test("a page range fetches its pages in one call, cut at the cap and at the last page, never refused", () => {
  // 0.53.0: an address takes `page N-M`. The cap of an unpaged read bounds a range too, so one call
  // never carries more than a whole original would; the label names the pages it returned — the address
  // that fetches them again — and the cap only when the cap, not the last page, ended it.
  const text = Array.from({ length: 8 }, (_, page) => `p${page + 1} ${"x".repeat(RECALL_PAGE_CHARS - 4)}\n`).join("")
  const page = (first, last) => text.slice((first - 1) * RECALL_PAGE_CHARS, last * RECALL_PAGE_CHARS)
  assert.equal(recallPage("E9", text, [2, 6]), `recall id=E9 page 2-6 (pages 2-6 of 8; next page: 7)\n${page(2, 6)}`)
  assert.equal(recallPage("E9", text, [3, 9]), `recall id=E9 page 3-7 (pages 3-7 of 8; a fetch returns 5 pages at most; next page: 8)\n${page(3, 7)}`, "the cap of an unpaged read cuts the range and says so")
  assert.equal(recallPage("E9", text, [6, 12]), `recall id=E9 page 6-8 (pages 6-8 of 8)\n${page(6, 8)}`, "the last page cuts the range, and needs no cap note beside `of 8`")
  assert.equal(recallPage("E9", text, [4, 12]), `recall id=E9 page 4-8 (pages 4-8 of 8)\n${page(4, 8)}`, "when the cap and the last page would end the range together, only `of 8` is said")
  assert.equal(recallPage("E9", text, [7, Number.MAX_SAFE_INTEGER]), recallPage("E9", text, [7, 8]), "a range past the last page allocates nothing for the pages it names")
  assert.equal(recallPage("E9", text, [8, 12]), `recall id=E9 page 8 (page 8 of 8)\n${page(8, 8)}`, "a range the last page cuts to one page reads as that page")
  assert.equal(recallPage("E9", text, [9, 12]), "recall id=E9 page 9-12 is out of range: this original has 8 pages; the last page is 8.")
  for (const one of [1, 4, 8]) assert.equal(recallPage("E9", text, [one, one]), recallPage("E9", text, one), "a range of one page is that page")
  assert.equal(recallPage("E9", text, [1, 5]), `recall id=E9 page 1-5 (pages 1-5 of 8; next page: 6)\n${page(1, 5)}`, "a range of exactly the cap is not cut, and says nothing about the cap")
  const image = { type: "file", uri: "data:image/png;base64,AAAA", mime: "image/png", name: "chart.png" }
  const files = [1, 2, 5, 6, 7].map((at) => ({ offset: (at - 1) * RECALL_PAGE_CHARS + 10, file: { ...image, name: `p${at}.png` } }))
  const ranged = recallPage("E9", text, [2, 6], files)
  assert.deepEqual(ranged.slice(1), [files[1].file, files[2].file, files[3].file], "attachments return on the pages of the range that hold their label")
  assert.deepEqual(recallPage("E9", text, [6, 12], files).slice(1), [files[3].file, files[4].file])
})
test("recall output contains complete original tool input and text or structured output", () => {
  const input = { path: "dir/file.ts", content: "é😀".repeat(5_000) }
  const value = "unclipped\n" + "output".repeat(8_000)
  const text = formatCall({ id: "call-1", name: "write", input, result: { type: "text", value } })
  assert.ok(text.startsWith("Tool call call-1\nTool: write\nInput:\n"))
  assert.ok(text.includes(JSON.stringify(input, null, 2)))
  assert.ok(text.endsWith(value))
  const mixed = [{ type: "text", text: "full" }, { type: "file", uri: "file:///x", mime: "image/png" }]
  const files = []
  const formatted = formatCall({ id: "call-2", name: "read", input: {}, result: { type: "content", value: mixed } }, files)
  assert.match(formatted, /full\n\[Attached image\/png: file:\/\/\/x\]/)
  assert.deepEqual(recallPage("call-2", formatted, 1, files).slice(1), [mixed[1]])
})

test("episode transcripts render readable full content without row or provider metadata", () => {
  const output = "full output\n" + "payload ".repeat(6_000) + "end of output"
  const rows = [
    { id: "row-user-secret", type: "user", text: "exact question", time: { created: 123 }, metadata: { trace: "private-user-metadata" } },
    { id: "row-assistant-secret", type: "assistant", time: { created: 456 }, tokens: { input: 99 }, cost: 8, content: [
      { type: "text", text: "useful answer", providerMetadata: { signature: "private-signature" } },
      { type: "reasoning", text: "private-reasoning", providerMetadata: { signature: "private-signature" } },
      { type: "tool", id: "tool-secret", name: "read", state: { status: "completed", input: { filePath: "src/x.ts" }, content: [
        { type: "text", text: output }, { type: "file", uri: "file:///x.png", mime: "image/png" },
      ] } },
    ] },
    { id: "row-shell-secret", type: "shell", command: "node test", output: { output: "shell output" } },
    { id: "row-synthetic-secret", type: "synthetic", text: "continued" },
    { id: "row-checkpoint-secret", type: "compaction", status: "completed", summary: "checkpoint summary" },
  ]
  const transcript = formatTranscript("E3", [...rows.map((row) => ({ id: row.id, text: JSON.stringify(row) })), { id: "missing-secret" }], { gap: true })
  assert.match(transcript, /^Episode E3: raw transcript/)
  assert.match(transcript, /some raw history was not archived/)
  assert.match(transcript, /\[User\]: exact question/)
  assert.match(transcript, /\[Assistant\]: useful answer/)
  assert.ok(transcript.includes(`[Tool read {"filePath":"src/x.ts"}]:\n${output}`))
  assert.match(transcript, /\[Attached image\/png: file:\/\/\/x.png\]/)
  assert.match(transcript, /\[Shell\]: node test\nshell output/)
  assert.match(transcript, /\[Synthetic\]: continued/)
  assert.match(transcript, /\[Checkpoint\]: checkpoint summary/)
  assert.match(transcript, /Unavailable archived row; recall gap/)
  assert.doesNotMatch(transcript, /row-(?:user|assistant|shell|synthetic|checkpoint)-secret|missing-secret|tool-secret|private-(?:user-metadata|signature|reasoning)|"tokens"|"cost"/)
  assert.match(formatTranscript("E4", [{ id: "bad", text: "invalid JSON" }]), /Invalid archived row; recall gap/)
})

test("archive search hits point to the exact page that contains the snippet", () => {
  const text = "a ".repeat(17_000) + " rarearchiveneedle " + "b ".repeat(17_000)
  const transcript = formatTranscript("E3", [{ id: "row-id", text: JSON.stringify({ id: "row-id", type: "user", text, metadata: { secret: "not-indexed" } }) }])
  const docs = [{ id: "E3", text: transcript }]
  const hit = search("rarearchiveneedle", docs)[0]
  assert.equal(hit.id, "E3")
  assert.equal(hit.page, Math.floor(transcript.indexOf("rarearchiveneedle") / RECALL_PAGE_CHARS) + 1)
  assert.match(paginate(transcript, hit.page).content, /rarearchiveneedle/)
  assert.deepEqual(search("not-indexed", docs), [])
})

test("elided tool data is searchable by page of the formatted call", () => {
  const input = { path: "visiblepath", content: "x ".repeat(18_000) + " hiddeninputneedle " + "y ".repeat(4_000) }
  const output = "a ".repeat(17_000) + " hiddenoutputneedle " + "b ".repeat(4_000)
  const text = formatCall({ id: "call-1", name: "write", input, result: { type: "text", value: output } })
  const docs = [{ id: "call-1", text }]
  for (const needle of ["hiddeninputneedle", "hiddenoutputneedle"]) {
    const hit = search(needle, docs)[0]
    assert.equal(hit.id, "call-1")
    assert.match(paginate(text, hit.page).content, new RegExp(needle))
  }
  assert.deepEqual(search("needle", [{ id: "E1", text: "" }]), [])
})

test("search never loses a token crossing a page boundary", () => {
  const marker = "UNIQUE_BOUNDARY_MARKER"
  const text = "a ".repeat(RECALL_PAGE_CHARS / 2 - 3) + marker + " tail"
  assert.ok(text.indexOf(marker) < RECALL_PAGE_CHARS && text.indexOf(marker) + marker.length > RECALL_PAGE_CHARS)
  const [hit] = search(marker, [{ id: "E1", text }])
  assert.equal(hit.id, "E1")
  assert.equal(hit.page, 1)
  assert.match(hit.snippet, /UNIQUE_BOUNDARY_MARKER/)
  assert.ok((paginate(text, hit.page).content + paginate(text, hit.page + 1).content).includes(marker))
  const astral = "😀".repeat(15_999) + " " + marker + " tail"
  assert.equal(search(marker, [{ id: "E2", text: astral }]).length, 1)
})

test("media recall returns original native files only on their own page, without base64 text", () => {
  const image = { type: "file", uri: "data:image/png;base64,AAAA", mime: "image/png", name: "chart.png" }
  const files = []
  const text = formatCall({ id: "media", name: "read", input: {}, result: { type: "content", value: [{ type: "text", text: "x ".repeat(3_500) }, image] } }, files)
  assert.equal(typeof recallPage("media", text, 1, files), "string")
  const page = recallPage("media", text, 2, files)
  assert.deepEqual(page.slice(1), [image])
  assert.doesNotMatch(page[0].text, /base64|AAAA/)
  assert.equal(recallPage("media", text, 3, files), "recall id=media page 3 is out of range: this original has 2 pages; the last page is 2.")
  const errorFiles = []
  const error = formatCall({ id: "error", name: "read", input: {}, result: { type: "error", value: { error: "failed", content: [image] } } }, errorFiles)
  assert.match(error, /failed/)
  assert.deepEqual(recallPage("error", error, 1, errorFiles).slice(1), [image])
  const json = { content: [{ type: "text", text: "not a tool content result" }], important: 42 }
  assert.ok(formatCall({ id: "json", name: "read", input: {}, result: { type: "json", value: json } }).includes(JSON.stringify(json, null, 2)))
  const repeatedFiles = []
  const repeated = formatCall({ id: "repeated", name: "read", input: {}, result: { type: "content", value: [
    { type: "text", text: "[Attached image/png: chart.png]\n" + "x ".repeat(3_500) }, image,
  ] } }, repeatedFiles)
  assert.equal(typeof recallPage("repeated", repeated, 1, repeatedFiles), "string", "a label in ordinary text must not move the file to the wrong page")
  assert.deepEqual(recallPage("repeated", repeated, 2, repeatedFiles).slice(1), [image])
})

test("user attachments retain inline bytes, searchable text, and native PDFs/images", () => {
  const files = []
  const input = { id: "u", type: "user", text: "question", files: [
    { mime: "image/png", name: "chart.png", data: "AAAA", source: { type: "uri", uri: "file:///changed.png" } },
    { mime: "application/pdf", name: "doc.pdf", data: "BBBB", source: { type: "inline" } },
    { mime: "text/plain", name: "notes.txt", data: Buffer.from("searchable café").toString("base64"), source: { type: "inline" } },
  ] }
  const text = formatTranscript("E1", [{ id: "u", text: JSON.stringify(input) }], { files })
  const result = recallPage("E1", text, 1, files)
  assert.deepEqual(result.slice(1).map((file) => file.uri), ["data:image/png;base64,AAAA", "data:application/pdf;base64,BBBB"])
  assert.match(result[0].text, /searchable café/)
  assert.doesNotMatch(result[0].text, /AAAA|BBBB|base64/)
  assert.equal(search("searchable", [{ id: "E1", text }]).length, 1)
})

test("the thinking layer renders a step's reasoning alone, labeled by the calls it precedes", () => {
  const attachment = Buffer.from("ATTACHMENT_BODY").toString("base64")
  const rows = [
    { id: "u1", type: "user", text: "exact user question", skills: [{ name: "skill", text: "SKILL_BODY" }], files: [{ mime: "text/plain", data: attachment }] },
    { id: "a1", type: "assistant", time: { created: 2 }, content: [
      { type: "reasoning", text: "first thought", providerMetadata: { signature: "private-signature" } },
      { type: "text", text: "useful answer" },
      { type: "reasoning", text: "second thought" },
      { type: "tool", id: "call-1", name: "read", state: { status: "completed", input: { path: "a.ts" }, content: [{ type: "text", text: "inline state output" }] } },
      { type: "tool", id: "call-2", name: "edit", state: { status: "completed", input: { path: "b.ts" } } },
    ] },
    { id: "a2", type: "assistant", content: [{ type: "text", text: "no reasoning here" }] },
    { id: "sh1", type: "shell", command: "node test", output: { output: "shell output" } },
  ].map((row) => ({ id: row.id, text: JSON.stringify(row) }))
  const thinking = formatTranscript("E9", rows, { layer: "thinking" })
  assert.equal(thinking, "Episode E9 — model thinking (past reasoning, unverified; not evidence of results)\n\n[Thinking before read, edit]:\nfirst thought\nsecond thought",
    "reasoning only: no dialogue, tool output, skill, attachment or provider metadata rides along")
  assert.doesNotMatch(thinking, /private-signature/)
  for (const layer of ["conversation", "tools", "full"]) {
    const text = formatTranscript("E9", rows, { layer })
    assert.doesNotMatch(text, /first thought|second thought/, `${layer}: only the thinking layer renders reasoning`)
  }
  assert.doesNotMatch(formatRow(rows[1].text), /first thought/, "the tools-layer row original is unchanged")
  assert.deepEqual(parseTarget("E57 layer thinking"), { kind: "episode", handle: "E57", layer: "thinking" })
  assert.equal(address("E57", 2, "thinking"), "E57 layer thinking page 2")
})

test("a step's reasoning ranks by its settled tail alone, so a hit's page is the page the thinking fetch returns", () => {
  const head = "headword explore ".repeat(600), filler = "filler words here ".repeat(300), tail = "settled on tailword ".repeat(200)
  const rows = [
    { id: "a1", type: "assistant", content: [
      { type: "reasoning", text: head + filler + tail },
      { type: "tool", id: "call-1", name: "read", state: { status: "completed", input: { path: "a.ts" } } },
      { type: "tool", id: "call-2", name: "edit", state: { status: "completed", input: { path: "b.ts" } } },
    ] },
    { id: "a2", type: "assistant", content: [{ type: "reasoning", text: "brief closing thought" }] },
  ].map((row) => ({ id: row.id, text: JSON.stringify(row) }))
  const echoes = []
  const rendered = formatTranscript("E9", rows, { layer: "thinking", echoes })
  // Echo: the 81-char header; then, in a 4,900-token step whose body starts at 113, the
  // 30-char label and everything but its last 1,000 tokens (4000 chars); a short step's label alone.
  assert.deepEqual(echoes, [[0, 81], [83, 15_713], [19_715, 19_727]])
  assert.equal(rendered.slice(113, 15_713), head + filler, "the head and the filler are echo")
  assert.equal(rendered.slice(15_713, 113 + 19_600), tail, "the shortest suffix at 1,000 tokens is the settled tail")
  const document = thinkingDocument("E9", { text: rendered, echoes })
  assert.equal(document.boost, THINKING_BOOST, "tails rank below equal evidence")
  for (const query of ["headword", "filler", "Thinking", "Episode", "before", "edit", "unverified"])
    assert.deepEqual(search(query, [document]), [], `${query}: the head, the filler and every label are echo`)
  for (const layer of LAYERS) for (const hit of search("tailword", [document], 10, layer)) {
    assert.equal(hit.thinking, true, layer)
    assert.match(paginate(rendered, hit.page).content, /settled on tailword/, `${layer}: a hit's page is the page its address fetches`)
  }
  // Pages 3 and 4 repeat one sentence: they are copies, and the first stands for both.
  assert.deepEqual(search("tailword", [document], 10, "thinking").map((hit) => [hit.page, hit.also ?? []]), [[3, [{ id: "E9", page: 4 }]]])
  const [brief] = search("brief", [document])
  assert.match(paginate(rendered, brief.page).content, /brief closing thought/, "a short step ranks whole")
  assert.deepEqual(parseTarget(address("E9", brief.page, "thinking")), { kind: "episode", handle: "E9", layer: "thinking", page: brief.page }, "every rendered address parses back to its layer")
  // The same bytes as a tool original: a tail never merges with the evidence it reasons about.
  const twin = { id: "call-1", text: paginate(rendered, 3).content, layer: "tools" }
  assert.deepEqual(search("tailword", [document, twin], 10, "full").map((hit) => [hit.id, hit.page, !!hit.thinking, hit.also ?? []]).sort(),
    [["E9", 3, true, [{ id: "E9", page: 4 }]], ["call-1", 1, false, []]])
  const bare = []
  const none = formatTranscript("E3", [{ id: "u1", text: JSON.stringify({ id: "u1", type: "user", text: "settled on tailword in user words" }) }], { layer: "thinking", echoes: bare })
  assert.equal(thinkingDocument("E3", { text: none, echoes: bare }), undefined, "an episode without reasoning yields no document and joins no corpus")
})

test("a reasoning block is counted whole only where its length leaves 1,000 tokens possible", () => {
  // The second echo ends at 95 (an 83-char header and a 12-char label) plus the tail's start in the body.
  const tailOf = (body) => {
    const echoes = []
    formatTranscript("E9", [{ id: "a1", text: JSON.stringify({ id: "a1", type: "assistant", content: [{ type: "reasoning", text: body }] }) }], { layer: "thinking", echoes })
    return echoes[1][1] - 95
  }
  // Up to 4,001 units the estimate decides: a block within the budget ranks whole, one past it does not.
  assert.equal(tailOf("a".repeat(4_001)), 0, "4,001 plain characters round to 1,000 tokens")
  assert.equal(tailOf("漢".repeat(1_000)), 0, "1,000 wide characters are 1,000 tokens")
  assert.equal(tailOf("漢".repeat(1_001)), 1, "1,001 wide characters are over the budget at a 401-unit length")
  // Past 4,001 units the length alone settles it, whatever the script.
  assert.equal(tailOf("a".repeat(4_002)), 2)
  assert.equal(tailOf("é" + "a".repeat(4_001)), 2)
  assert.equal(tailOf("𩬁".repeat(2_001)), 2_002, "a supplementary wide character is two units and one token: 1,000 of them are the tail")
  assert.equal(tailOf("𩬁".repeat(2_001) + "a") % 2, 0, "a tail that lands inside a pair starts after it")
})

test("layer matrix: conversation renders runnable tags, tools the originals, full interleaves both", () => {
  const rows = [
    { id: "u1", type: "user", text: "exact user question", time: { created: 1 } },
    { id: "a1", type: "assistant", time: { created: 2 }, content: [
      { type: "reasoning", text: "hidden reasoning" },
      { type: "text", text: "useful answer" },
      { type: "tool", id: "call-1", name: "read", state: { status: "completed", input: { path: "a.ts" }, content: [{ type: "text", text: "inline state output" }] } },
      { type: "tool", id: "call-echo", name: "recall", state: { status: "completed", input: { query: "old" }, content: [{ type: "text", text: "quoted old evidence" }] } },
    ] },
    { id: "sh1", type: "shell", command: "node test", output: { output: "shell output" } },
  ].map((row) => ({ id: row.id, text: JSON.stringify(row) }))
  const call = (id) => id === "call-1" ? { id, name: "read", input: { path: "a.ts" }, result: { type: "text", value: "original output from calls/" } } : undefined

  const conversation = formatTranscript("E9", rows, { layer: "conversation", call })
  assert.match(conversation, /^Episode E9 — conversation/)
  assert.match(conversation, /\[User\]: exact user question/)
  assert.match(conversation, /\[Assistant\]: useful answer/)
  assert.match(conversation, /\[Tool read \{"path":"a\.ts"\} → recall id=call-1\]/)
  assert.match(conversation, /\[Tool recall \{"query":"old"\} → recall id=call-echo\]/)
  assert.match(conversation, /\[Shell node test → recall id=sh1\]/)
  assert.doesNotMatch(conversation, /inline state output|original output from calls\/|shell output|quoted old evidence/, "commands are tags; every output is one hop away")

  const tools = formatTranscript("E9", rows, { layer: "tools", call })
  assert.match(tools, /^Episode E9 — tool output/)
  assert.ok(tools.includes(`[Tool read {"path":"a.ts"}]:\noriginal output from calls/`), "tools layer renders the call original, not the in-row state")
  assert.ok(tools.includes(`[Tool recall {"query":"old"}]:\nquoted old evidence`))
  assert.ok(tools.includes(`[Shell]: node test\nshell output`))
  assert.doesNotMatch(tools, /exact user question|useful answer/, "no dialogue at the tools depth")

  const full = formatTranscript("E9", rows, { layer: "full", call })
  assert.match(full, /^Episode E9: raw transcript/)
  for (const fragment of ["exact user question", "useful answer", "original output from calls/", "shell output"]) assert.ok(full.includes(fragment))
  for (const text of [conversation, tools, full]) assert.doesNotMatch(text, /hidden reasoning/, "reasoning is never rendered")
})

test("a row archived without a completed call's output renders the call original, or names the gap", () => {
  const tool = (id, state) => ({ type: "tool", id, name: "read", state })
  const stripped = { id: "a1", type: "assistant", content: [
    tool("call-1", { status: "completed", input: { path: "a.ts" } }),
    tool("call-2", { status: "completed", input: { path: "b.ts" }, content: [] }),
    tool("call-3", { status: "error", input: { path: "c.ts" }, error: "boom" }),
  ] }
  const rows = [{ id: "a1", text: JSON.stringify(stripped) }]
  const gap = "[Tool output unavailable: its call original cannot be read; recall gap call-1]"
  const call = (id) => id === "call-1" ? { id, name: "read", input: { path: "a.ts" }, result: { type: "text", value: "original from calls/" } } : undefined

  const resolved = formatTranscript("E1", rows, { layer: "tools", call })
  assert.ok(resolved.includes('[Tool read {"path":"a.ts"}]:\noriginal from calls/'), "the output comes from the call original")
  assert.doesNotMatch(resolved, /unavailable/, "a readable original shows no gap")
  for (const options of [{ layer: "tools", call: () => undefined }, { layer: "full" }, { layer: "full", call: () => undefined }]) {
    const text = formatTranscript("E1", rows, options)
    assert.ok(text.includes(`[Tool read {"path":"a.ts"}]:\n${gap}`), "a missing original is a named gap, not an empty output")
    assert.equal(text.split("Tool output unavailable").length - 1, 1, "a live empty output and an error are not gaps")
    assert.ok(text.includes("boom"), "an error part keeps its error text")
  }
  const live = formatTranscript("E1", [{ id: "a1", text: JSON.stringify({ ...stripped, content: [tool("call-9", { status: "completed", input: {}, content: [] })] }) }], { layer: "tools" })
  assert.doesNotMatch(live, /unavailable/, "a live empty output renders empty")
})

test("conversation tags identify heavy calls without carrying them; originals stay one hop away", () => {
  const script = `#!/usr/bin/env python3\n` + Array.from({ length: 120 }, (_, i) => `print("step ${i} of the hand rolled script")`).join("\n")
  const rows = [
    { id: "u1", type: "user", text: "run the migration" },
    { id: "a1", type: "assistant", content: [
      { type: "text", text: "writing it live" },
      { type: "tool", id: "call-write", name: "write", state: { status: "completed", input: { path: "migrate.py", content: script }, content: [] } },
    ] },
    { id: "sh1", type: "shell", command: `python3 - <<'EOF'\n${script}\nEOF`, output: { output: "done" } },
  ].map((row) => ({ id: row.id, text: JSON.stringify(row) }))
  const call = { id: "call-write", name: "write", input: { path: "migrate.py", content: script }, result: { type: "text", value: "wrote it" } }
  const resolve = (id) => (id === "call-write" ? call : undefined)

  const conversation = formatTranscript("E9", rows, { layer: "conversation", call: resolve })
  const toolTag = conversation.split("\n").find((line) => line.startsWith("[Tool write"))
  assert.ok(toolTag !== undefined)
  assert.match(toolTag, /… \(\+\d+ chars\) → recall id=call-write\]$/)
  assert.ok(toolTag.length < "[Tool write ".length + TAG_INPUT_CHARS + 30 + " → recall id=call-write]".length, "a heavy input leaves only its head in the tag")
  assert.ok(!conversation.includes("step 119"), "the conversation layer carries the tag head, not the script body")

  const shellStart = conversation.indexOf("[Shell python3")
  const shellTag = conversation.slice(shellStart, conversation.indexOf("→ recall id=sh1]", shellStart) + 16)
  assert.ok(shellTag.includes("… (+"), "a heredoc command is capped like a tool input")
  assert.ok(!shellTag.includes("step 119"))

  // What the tag drops stays one hop away: the full layer and the call original keep the script
  // (the original carries it JSON-escaped; the full layer's shell row carries it raw).
  const full = formatTranscript("E9", rows, { layer: "full", call: resolve })
  assert.ok(full.includes(script), "the full layer stays the complete raw transcript")
  const original = formatCall(call)
  assert.ok(original.includes("step 119 of the hand rolled script"), "the call original keeps the whole input")

  // Script content's search home is its original, not the dialogue.
  const documents = [
    { id: "E9", text: conversation, layer: "conversation" },
    { id: "call-write", text: original, layer: "tools" },
    { id: "sh1", text: formatRow(rows[2].text, resolve), layer: "tools" },
  ]
  assert.deepEqual(search("119", documents, 40, "conversation"), [], "script bodies are not conversation homes")
  assert.deepEqual(new Set(search("119", documents, 40, "full").map((hit) => hit.id)), new Set(["call-write", "sh1"]))
})

test("tag caps land exactly: no marker at the boundary, no split surrogate pairs", () => {
  const at = (path) => [{ id: "a", type: "assistant", content: [
    { type: "tool", id: "call-1", name: "write", state: { status: "completed", input: { path }, content: [] } },
  ] }]
  const render = (path) => formatTranscript("E1", at(path).map((row) => ({ id: row.id, text: JSON.stringify(row) })), { layer: "conversation" })
  // `{"path":"` + 189 + `"}` is exactly TAG_INPUT_CHARS: shown whole, no marker.
  const exact = render("x".repeat(TAG_INPUT_CHARS - 11))
  assert.ok(exact.includes(`[Tool write {"path":"${"x".repeat(TAG_INPUT_CHARS - 11)}"} → recall id=call-1]`))
  assert.ok(!exact.includes("… (+"))
  // One char over: the marker names exactly what was omitted.
  assert.match(render("x".repeat(TAG_INPUT_CHARS - 10)), /… \(\+1 chars\) → recall id=call-1\]/)
  // A surrogate pair straddling the cut is kept whole: the last shown char is not a lone high surrogate.
  const emoji = render("x".repeat(TAG_INPUT_CHARS - 10) + "😀".repeat(30))
  const head = emoji.slice(emoji.indexOf('"path":"') + 8, emoji.indexOf("… (+"))
  const units = [...head]
  const last = units.at(-1)
  assert.ok(last !== undefined && last.length === 1 && last.charCodeAt(0) < 0xd800, "the cut never ends on a lone high surrogate")
  assert.match(emoji, /… \(\+\d+ chars\) → recall id=call-1\]/)
})

test("injected content tags in conversation, homes in the row original: skills and inline text", () => {
  const skillBody = Array.from({ length: 60 }, (_, index) => `skill directive line ${index} for the bench phone`).join("\n")
  const reportBody = Array.from({ length: 30 }, (_, index) => `report skill body line ${index}`).join("\n")
  const logText = "attached bench log line ".repeat(300)
  const rows = [
    { id: "msg_user1", type: "user", text: "use the companion skill", skills: [{ name: "companion", text: skillBody }], files: [
      { mime: "text/plain", name: "benchlog.txt", data: Buffer.from(logText).toString("base64") },
      { mime: "image/png", name: "chart.png", data: "AAAA", source: { type: "uri", uri: "file:///chart.png" } },
    ] },
    { id: "msg_skill1", type: "skill", name: "report", text: reportBody },
  ].map((row) => ({ id: row.id, text: JSON.stringify(row) }))

  const conversationFiles = []
  const conversation = formatTranscript("E2", rows, { layer: "conversation", files: conversationFiles })
  assert.match(conversation, /\[User\]: use the companion skill/)
  assert.match(conversation, new RegExp(`\\[Skill activated: companion \\(${skillBody.length} chars\\) → recall id=msg_user1\\]`))
  assert.match(conversation, /\[Attached text\/plain: benchlog\.txt \(\d+ chars\) → recall id=msg_user1\]/)
  assert.match(conversation, /\[Skill activated: report \(\d+ chars\) → recall id=msg_skill1\]/)
  assert.match(conversation, /\[Attached image\/png: chart\.png\]/, "media stays a native label, not a counted tag")
  assert.deepEqual(conversationFiles.map((item) => item.file.uri), ["data:image/png;base64,AAAA"])
  assert.ok(!conversation.includes("skill directive line 30") && !conversation.includes("bench log line"), "injected bodies never ride the dialogue")

  const full = formatTranscript("E2", rows, { layer: "full" })
  assert.ok(full.includes(skillBody) && full.includes(logText) && full.includes(reportBody), "the full layer keeps everything inline")

  const userHome = formatRow(rows[0].text)
  assert.ok(userHome.includes(skillBody) && userHome.includes(logText))
  assert.ok(!userHome.includes("use the companion skill"), "the user's words stay in the conversation home")
  assert.equal(formatRow(rows[1].text), `[Skill activated: report]\n${reportBody}`)
  assert.equal(formatRow(JSON.stringify({ id: "msg_plain", type: "user", text: "just words" })), "", "a user row without injected content joins no corpus")

  const documents = [
    { id: "E2", text: conversation, layer: "conversation" },
    { id: "msg_user1", text: userHome, layer: "tools" },
    { id: "msg_skill1", text: formatRow(rows[1].text), layer: "tools" },
  ]
  assert.deepEqual(search("directive", documents, 40, "conversation"), [], "skill bodies are not conversation homes")
  assert.deepEqual(search("directive", documents, 40, "full").map((hit) => hit.id), ["msg_user1"])
  assert.equal(search("report skill body", documents, 40, "tools")[0].id, "msg_skill1", "the skill row's own home ranks first for its body")
})

test("parseTarget reads every rendered address and rejects what it cannot mean", () => {
  assert.deepEqual(parseTarget("catalog"), { kind: "catalog" })
  assert.deepEqual(parseTarget("catalog all"), { kind: "catalog", all: true })
  assert.deepEqual(parseTarget("catalog E7"), { kind: "catalog", entry: "E7" })
  assert.deepEqual(parseTarget("catalog E7 page 2"), { kind: "catalog", entry: "E7", page: 2 })
  assert.deepEqual(parseTarget("catalog all page 3"), { kind: "catalog", all: true, page: 3 })
  assert.deepEqual(parseTarget("catalog objective E7"), { kind: "catalog", objective: "E7" })
  assert.deepEqual(parseTarget("catalog objective E7 page 2"), { kind: "catalog", objective: "E7", page: 2 })
  assert.match(parseTarget("catalog all objective E7").message, /one view/)
  assert.match(parseTarget("catalog E7 objective E7").message, /one view/)
  assert.match(parseTarget("catalog objective").message, /Cannot parse catalog target near "objective"/)
  assert.match(parseTarget("catalog objective E7 objective E8").message, /Cannot parse catalog target near "objective"/)
  assert.deepEqual(parseTarget("E57"), { kind: "episode", handle: "E57" })
  assert.deepEqual(parseTarget("id=E57"), { kind: "episode", handle: "E57" }, "a copied field marker is tolerated")
  assert.deepEqual(parseTarget("recall id=E57 layer tools page 2"), { kind: "episode", handle: "E57", layer: "tools", page: 2 }, "so is the whole rendered suggestion")
  assert.deepEqual(parseTarget("E57 layer tools page 2"), { kind: "episode", handle: "E57", layer: "tools", page: 2 })
  // 0.53.0: a range of pages is part of the address, on every paged target.
  assert.deepEqual(parseTarget("recall id=E57 layer tools page 2-6"), { kind: "episode", handle: "E57", layer: "tools", page: [2, 6] }, "the range the overview suggests")
  assert.deepEqual(parseTarget("catalog E7 page 2–4"), { kind: "catalog", entry: "E7", page: [2, 4] }, "the page map's en dash reads as a range too")
  for (const dash of ["\u2010", "\u2011", "\u2012", "\u2014", "\u2015", "\u2212"]) assert.deepEqual(parseTarget(`E57 page 2${dash}6`).page, [2, 6], "any dash a model may type reads as the range's hyphen")
  assert.deepEqual(parseTarget("catalog objective E7 page 2-4"), { kind: "catalog", objective: "E7", page: [2, 4] })
  assert.deepEqual(parseTarget("msg_9f page 3-3"), { kind: "opaque", handle: "msg_9f", page: 3 }, "a range of one page is that page")
  assert.deepEqual(parseTarget("E57 page 3-9007199254740991"), { kind: "episode", handle: "E57", page: [3, Number.MAX_SAFE_INTEGER] }, "a range is never refused for its width: the fetch clamps it")
  assert.match(parseTarget("E57 page 6-2").message, /Page range "6-2" is reversed: the first page comes first, as page <n>-<m>\./)
  assert.match(parseTarget("catalog all page 2-0").message, /Page must be a positive safe integer/)
  assert.match(parseTarget("catalog E7 page 2-9007199254740992").message, /Page must be a positive safe integer/)
  assert.match(parseTarget("E57 page 2-x").message, /Cannot parse target near "page"\. Use: <target> \[layer conversation\|tools\|full\] \[page N \| N-M\]\./)
  assert.match(parseTarget("catalog sideways page 2-6").message, /Use: catalog \[all \| E<n> \| objective E<n>\] \[page N \| N-M\]\./)
  assert.deepEqual(parseTarget("call_01HZ2a3"), { kind: "opaque", handle: "call_01HZ2a3" })
  assert.deepEqual(parseTarget("msg_9f page 3"), { kind: "opaque", handle: "msg_9f", page: 3 })
  assert.match(parseTarget("catalog layer full").message, /Cannot parse catalog target near "layer"/)
  assert.match(parseTarget("catalog all E7").message, /one view/)
  assert.match(parseTarget("catalog E7 E8").message, /Cannot parse catalog target near "E8"/)
  assert.match(parseTarget("call_01HZ2a3 layer tools").message, /layer applies only to an episode/)
  assert.match(parseTarget("E57 sideways 2").message, /Cannot parse target near "sideways"/)
  assert.match(parseTarget("").message, /Provide a target/)
  assert.match(parseTarget("E57 page 0").message, /Page must be a positive safe integer/, "a zero page in an address is a client error, not a failure")
  assert.match(parseTarget("catalog E7 page 0").message, /Page must be a positive safe integer/)
  assert.match(parseTarget(`E57 ${"q".repeat(300)}`).message, new RegExp(`near "${"q".repeat(120)}…`), "a pathological token is clipped, not echoed")
})

test("resolveHandle resolves like git: exact, then unique prefix, else ambiguous or unmatched", () => {
  const ids = ["call-1", "call-22", "msg-row"]
  assert.deepEqual(resolveHandle("call-1", ids), { id: "call-1" }, "an exact id wins even when it prefixes another")
  assert.deepEqual(resolveHandle("call-2", ids), { id: "call-22" })
  assert.deepEqual(resolveHandle("msg", ["msg-row", "msg"]), { id: "msg" })
  const ambiguous = resolveHandle("call", ids)
  assert.match(ambiguous.error, /Ambiguous target "call"; candidates: call-1, call-22/)
  assert.match(resolveHandle("nope", ids).error, /No matching episode, tool call, or archived row for "nope". Try a query search by content instead\./)
  const flooded = resolveHandle("z".repeat(500), ids).error
  assert.ok(flooded.length < 250 && flooded.includes(`"${"z".repeat(120)}…"`), "a giant unmatched handle is clipped, not echoed")
})

test("address renders the lean copy-paste target and layers fill only what the address omits", () => {
  assert.equal(address("E57"), "E57")
  assert.equal(address("E57", 2), "E57 page 2")
  assert.equal(address("E57", 2, "conversation"), "E57 page 2", "the default layer is never spelled out")
  assert.equal(address("E57", undefined, "full"), "E57 layer full")
  assert.equal(address("E57", 2, "tools"), "E57 layer tools page 2")
  assert.equal(address("call_01HZ2a3bcdef456"), "call_01HZ2a3bcdef456", "rendered opaque ids are complete, never colliding fixed-length prefixes")
  const parsed = parseTarget(address("E57", 2, "tools"))
  assert.deepEqual(parsed, { kind: "episode", handle: "E57", layer: "tools", page: 2 })
  const opaque = parseTarget(address("call_01HZ2a3bcdef456", 3))
  assert.deepEqual(resolveHandle(opaque.handle, ["call_01HZ2a3bcdef456"]), { id: "call_01HZ2a3bcdef456" }, "every rendered address resolves back to its original")
  for (const layer of LAYERS) assert.ok(parseTarget(address("E57", 1, layer)).kind === "episode")
})

test("formatRow renders the exact tools-layer bytes an opaque row fetch pages through", () => {
  const row = { id: "row-shell-1", type: "shell", command: "node test", output: { output: "rowneedle " + "x ".repeat(4_000) } }
  const rendered = formatRow(JSON.stringify(row))
  assert.ok(rendered.startsWith("[Shell]: node test\nrowneedle "))
  const hit = search("rowneedle", [{ id: "row-shell-1", text: rendered, layer: "tools" }], 10, "tools")[0]
  assert.equal(hit.page, 1)
  assert.equal(paginate(rendered, hit.page).content + paginate(rendered, hit.page + 1).content, rendered, "hit pages join back to the exact fetched bytes")
  const whole = recallPage(shortId("row-shell-1"), rendered)
  assert.ok(whole.endsWith(rendered), "a whole-output fetch returns the exact rendered bytes")
  assert.equal(typeof whole, "string", "text-only rows carry no file parts")
  assert.equal(formatRow("corrupt not json {"), "[Invalid archived row; recall gap]", "a row that cannot parse degrades to the gap marker, not an error")
})

test("archive notes and thinking tails rank at every depth, labeled; a thinking-layer query ranks tails alone", () => {
  const documents = [
    { id: "E1", text: "conversation text", layer: "conversation" },
    { id: "E1#note", note: true, text: "author conclusions with selector keyword" },
    { id: "call-1", text: "tool output home", layer: "tools" },
    { id: "E2", text: "settled reasoning with selector keyword", thinking: true, boost: THINKING_BOOST },
  ]
  // The note is the author's written conclusions: the most curated text in the archive.
  // A tail is past model reasoning: ranked beside it at every depth, labeled, below equal evidence.
  for (const layer of ["conversation", "tools", "full"]) {
    const hits = search("selector", documents, 10, layer)
    assert.deepEqual(hits.map((hit) => hit.id), ["E1#note", "E2"], layer)
    assert.equal(hits[0].note, true, layer)
    assert.equal(hits[1].thinking, true, layer)
    assert.ok(Math.abs(hits[1].score / hits[0].score - THINKING_BOOST) < 1e-9, `${layer}: the boost reaches the hit`)
  }
  assert.deepEqual(search("selector", documents, 10, "thinking").map((hit) => hit.id), ["E2"], "the thinking layer ranks tails alone")
  for (const query of ["conversation", "tool output"])
    assert.deepEqual(search(query, documents, 10, "thinking"), [], `${query}: dialogue and originals stay in their homes at the thinking layer`)
  assert.deepEqual(search("conversation", documents, 10, "conversation").map((hit) => hit.id), ["E1"])
  assert.deepEqual(search("conversation", documents, 10, "tools"), [], "a layer's originals still hold to their home")
  assert.deepEqual(search("tool output", documents, 10, "tools").map((hit) => hit.id), ["call-1"])
  assert.deepEqual(search("tool output", documents, 10, "conversation"), [])
})

test("formatCall marks a whole recall original as an echo: its query only names what was sought, its output quotes another original", () => {
  const output = "Historical evidence, page 1\n- recall E1 page 1: quoted original evidence"
  const echoes = []
  const text = formatCall({ id: "call-r", name: "recall", input: { query: "needlequery" }, result: { type: "text", value: output } }, [], echoes)
  assert.deepEqual(echoes, [[0, text.length]])
  const call = { id: "call-r", text, echoes, layer: "tools" }
  for (const query of ["Historical", "needlequery"])
    assert.deepEqual(search(query, [call], 10, "tools").map((hit) => hit.id), [], `${query}: a re-presentation never ranks, not even by its own query`)
  assert.deepEqual(search("Historical", [call, { id: "E1", text: "Historical original evidence", layer: "conversation" }], 10, "full").map((hit) => hit.id), ["E1"])
  const plain = []
  formatCall({ id: "call-1", name: "read", input: {}, result: { type: "text", value: output } }, [], plain)
  assert.deepEqual(plain, [], "only recall outputs are echoes")
})

test("a document's boost re-ranks equal matches but never rescues a zero match, and graduated carries onto hits", () => {
  const documents = [
    { id: "E1", text: "needle alpha", graduated: { session: "ses_old", end: 1_000 } },
    { id: "E2", text: "needle beta", boost: 2 },
  ]
  const hits = search("needle", documents)
  assert.deepEqual(hits.map((hit) => hit.id), ["E2", "E1"], "the boosted twin outranks the equal match")
  assert.equal(hits[1].score * 2, hits[0].score)
  assert.deepEqual(hits[1].graduated, { session: "ses_old", end: 1_000 }, "graduated provenance rides the hit")
  assert.deepEqual(search("absent", [{ id: "E3", text: "needle", boost: 100 }]), [], "boost cannot create a match")
})

test("recencyBoost gives fresh notes a small advantage without erasing old relevance", () => {
  const now = Date.now(), day = 24 * 60 * 60 * 1_000
  assert.equal(recencyBoost(now, now), 1)
  assert.ok(Math.abs(recencyBoost(now - 15 * day, now) - 0.95) < 1e-12)
  assert.equal(recencyBoost(now - 30 * day, now), 0.9)
  assert.equal(recencyBoost(now - 40 * day, now), 0.9, "old notes keep a positive floor")
  assert.equal(recencyBoost(now + day, now), 1, "a future end clamps to one")
})

test("formatGraduated renders the provenance header and the whole note text", () => {
  const rendered = formatGraduated({ id: "P7", note: "First\nWork: rotated the secret", session: "ses_0123456789abcdef" })
  assert.equal(rendered, "Graduated session note P7 (from session ses_0123456789abcdef)\nFirst\nWork: rotated the secret")
})

test("rendered opaque IDs and ambiguity candidates remain distinct after their first twelve characters", () => {
  const ids = ["msg_019abcde0000000000000001", "msg_019abcde0000000000000002"]
  assert.notEqual(address(ids[0]), address(ids[1]))
  const ambiguity = resolveHandle(ids[0].slice(0, 12), ids).error
  for (const id of ids) {
    assert.ok(ambiguity.includes(id))
    assert.deepEqual(resolveHandle(parseTarget(address(id, 2)).handle, ids), { id })
  }
})

test("ordinary CJK substrings and mixed identifiers are searchable without whitespace", () => {
  const documents = [
    { id: "E1", text: "認証設定を修正しました。src/auth.tsのOAuth設定も確認。" },
    { id: "E2", text: "데이터베이스연결설정을수정했습니다" },
    { id: "E3", text: "更新数据库连接设置，确认认证流程。𠀀𠀁𠀂" },
  ]
  for (const [query, id] of [["設定", "E1"], ["OAuth", "E1"], ["연결설정", "E2"], ["连接设置", "E3"], ["𠀁𠀂", "E3"]]) {
    const hits = search(query, documents)
    assert.equal(hits[0].id, id, query)
    assert.ok(hits[0].snippet.isWellFormed(), query)
  }
})

test("unsafe page integers and huge sparse catalog ranges are rejected before allocation", () => {
  for (const page of ["9007199254740992", "9".repeat(400)]) {
    assert.match(parseTarget(`E1 page ${page}`).message, /positive safe integer/)
    assert.match(parseTarget(`catalog page ${page}`).message, /positive safe integer/)
  }
  for (const page of [NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 1.5, 0, -1]) {
    assert.throws(() => paginate("text", page), /Invalid/)
    assert.throws(() => recallPage("E1", "text", page), /Invalid/)
  }
  for (const range of [[2, 1], [0, 3], [NaN, 3], [1.5, 3], [1, Infinity], [1, Number.MAX_SAFE_INTEGER + 1]]) assert.throws(() => recallPage("E1", "text", range), /Invalid/)
  const rendered = formatCatalog([{ id: "E1", note: "one" }, { id: `E${Number.MAX_SAFE_INTEGER}`, note: "far away" }])
  assert.doesNotMatch(rendered, /Missing ids/)
  assert.ok(rendered.length < 500)
})

test("old-note ranking still follows relevance rather than ID order after thirty days", () => {
  const now = 100 * 86_400_000
  const documents = [
    { id: "P1", text: "unrelated background needle", boost: recencyBoost(1, now) },
    { id: "P99", text: "needle needle exact_error", boost: recencyBoost(1, now) },
  ]
  const hits = search("needle exact_error", documents)
  assert.equal(hits[0].id, "P99")
  assert.ok(hits.every((hit) => hit.score > 0))
})

test("an exact phrase outranks frequent generic words without hiding broader lexical matches", () => {
  const documents = [
    { id: "bag", text: "session this in very ".repeat(80) },
    { id: "phrase", text: "The user said: In this very session, verify the release." },
    { id: "partial", text: "this session has a different purpose" },
  ]
  for (const query of ["In this very session", '"In this very session"']) {
    const hits = search(query, documents)
    assert.equal(hits[0].id, "phrase", query)
    assert.ok(hits.some((hit) => hit.id === "bag"), "ranking preference is not a silent hard filter")
    assert.ok(hits.some((hit) => hit.id === "partial"))
  }
})

test("compact query coverage outranks scattered equal-frequency words", () => {
  const filler = "neutral ".repeat(70)
  const hits = search("capacity gate reserve", [
    { id: "scattered", text: `capacity ${filler}gate ${filler}reserve` },
    { id: "near", text: `capacity has a gate with reserve ${filler}${filler}` },
  ])
  assert.equal(hits[0].id, "near")
  assert.ok(hits[0].score > hits[1].score)
})

test("exact structured identifiers prefer punctuation and whole tokens, not component bags or suffixes", () => {
  const hits = search("src/auth.ts ERROR_401 requestCompact", [
    { id: "components", text: "src auth ts ERROR_401 requestCompact ".repeat(50) },
    { id: "suffix", text: "src/auth.tsx ERROR_4019 requestCompactLater" },
    { id: "exact", text: "Fixed src/auth.ts after ERROR_401 in requestCompact." },
  ])
  assert.equal(hits[0].id, "exact")
  assert.ok(hits.some((hit) => hit.id === "components"), "component keywords still recall potentially useful evidence")
  assert.deepEqual(search("ERROR_401", [{ id: "suffix", text: "ERROR_4019" }]), [], "whole identifiers never become substring matches")
  const path = search("src/auth.ts", [{ id: "spaces", text: "src auth ts" }, { id: "path", text: "src/auth.ts" }])
  assert.equal(path[0].id, "path")
})

test("quoted subphrases and normalized Unicode identifiers retain original snippet offsets", () => {
  const exact = `😀 ${"padding ".repeat(120)}A CAFE\u0301\nreport in src/cafe\u0301.ts fixes the ceiling.`
  const documents = [
    { id: "reordered", text: "report café ceiling src café ts ".repeat(40) },
    { id: "exact", text: exact },
  ]
  const [hit] = search('ceiling "café report" src/café.ts', documents)
  assert.equal(hit.id, "exact")
  assert.match(hit.snippet, /CAFE\u0301 report/)
  assert.ok(hit.snippet.isWellFormed())
  assert.ok(paginate(exact, hit.page).content.includes("src/cafe\u0301.ts"))
})

test("a literal opens on a word that carries no term, and on one that carries several roles", () => {
  // A word run of any length is one word, but an identifier is capped at 1024 characters: the query's
  // one term is "7" × 1025 and its identifier "7" × 1024 opens on a word no term names. A page whose
  // only term were scattered would still be located by that identifier alone.
  const page = "7".repeat(1024) + " tail " + "7".repeat(1025)
  const [hit] = search("7".repeat(1025), [{ id: "E1", text: page }])
  assert.deepEqual(hit.identifiers, ["7".repeat(1024)], "the identifier is found on the page that holds it")
  assert.deepEqual(search("7".repeat(1025), [{ id: "E2", text: "7".repeat(1024) + " tail" }])[0]?.identifiers, undefined, "and named nowhere it is absent")
  // A phrase's first word carries a term and opens the phrase: one word, both roles.
  const quoted = search('"def ghi" abc', [{ id: "scattered", text: "abc ghi def ".repeat(60) }, { id: "phrase", text: "abc def ghi" }])
  assert.equal(quoted[0].id, "phrase", "the phrase ranks first")
  assert.ok(quoted.some((found) => found.id === "scattered"), "the broader lexical match is not hidden")
})

test("phrase preference never bridges a recall echo and centers a genuine later phrase", () => {
  const echoed = "budget gate reserve ".repeat(40)
  const text = `budget ${echoed}gate reserve\n${"plain ".repeat(170)}budget gate reserve is the genuine conclusion`
  const [hit] = search('"budget gate reserve"', [{ id: "E1", text, echoes: [[7, 7 + echoed.length]] }])
  assert.match(hit.snippet, /genuine conclusion/)
  assert.doesNotMatch(hit.snippet, /budget gate reserve budget gate reserve/)
  assert.deepEqual(search('"budget gate reserve"', [{ id: "echo", text: echoed, echoes: [[0, echoed.length]] }]), [])
})

const none = { places: [], absent: [], rest: [] }

test("a search page says where the exact identifiers its hits do not show are archived, and nothing when it shows them", () => {
  const corpus = [{ id: "E1", text: "we discussed alpha at length", layer: "conversation" }, { id: "call-1", text: "alpha ran with beta-2 installed", layer: "tools", outsideChain: true }]
  const found = pointers("alpha beta-2", corpus, "conversation", search("alpha beta-2", corpus, MAX_SEARCH_HITS, "conversation"))
  assert.deepEqual(found, { ...none, places: [{ identifiers: ["beta-2"], target: "call-1 page 1", home: "tools", below: false, outsideChain: true, excerpt: "alpha ran with beta-2 installed" }] })
  assert.equal(formatPointers(found), `- "beta-2" in tool output (outside the active episode chain) — recall id=call-1 page 1: alpha ran with beta-2 installed`)
  const held = [{ id: "E1", text: "alpha ran with beta-2", layer: "conversation" }]
  assert.deepEqual(pointers("alpha beta-2", held, "conversation", search("alpha beta-2", held, MAX_SEARCH_HITS, "conversation")), none)
})

test("a merged hit shows its kept page alone: an identifier only a copy holds still gets its pointer, to that copy", () => {
  const corpus = [{ id: "E9", text: "alpha alpha alpha", layer: "conversation" }, { id: "E8", text: "alpha and beta-2", layer: "conversation" }, { id: "call-1", text: "beta-2 output", layer: "tools" }]
  const merged = [{ id: "E9", page: 1, score: 2, snippet: "alpha alpha alpha", identifiers: ["beta-2"], also: [{ id: "E8", page: 1 }] }]
  // The copy first; a line left over adds the tool page, a second home.
  assert.deepEqual(pointers("alpha beta-2", corpus, "conversation", merged).places.map((place) => [place.identifiers, place.target]), [[["beta-2"], "E8 page 1"], [["beta-2"], "call-1 page 1"]])
  const tools = [corpus[0], corpus[2]]
  assert.deepEqual(pointers("alpha beta-2", tools, "conversation", merged).places.map((place) => place.target), ["call-1 page 1"])
})

test("a place already past the first page of hits is named lower in this result, on one line", () => {
  const ids = Array.from({ length: SEARCH_PAGE_HITS + 1 }, (_, at) => `E${at + 1}`)
  const corpus = ids.map((id) => ({ id, text: id === ids.at(-1) ? "alpha beta-2" : "alpha", layer: "conversation" }))
  const hits = corpus.map((document) => ({ id: document.id, page: 1, score: 1, snippet: document.text, match: [0, 5] }))
  const found = pointers("alpha beta-2", corpus, "conversation", hits)
  assert.deepEqual(found.places.map((place) => [place.identifiers, place.target, place.below]), [[["beta-2"], "E11 page 1", true]])
  assert.equal(formatPointers(found), `- "beta-2" lower in this result — recall id=E11 page 1: alpha beta-2`)
})

test("at the full depth the page's own search is the pointer probe: given its unbounded ranking, pointers() searches nothing and finds the same", () => {
  const corpus = ["E1", "E2", "E3", "E4", "E5"].map((id) => ({ id, text: id === "E5" ? "alpha beta-2" : "alpha", layer: "conversation" }))
  const ranked = search("alpha beta-2", corpus, Number.MAX_SAFE_INTEGER)
  // A search applies its limit last: the page's hits are a slice of the unbounded ranking.
  assert.deepEqual(ranked.slice(0, MAX_SEARCH_HITS), search("alpha beta-2", corpus, MAX_SEARCH_HITS))
  // The page lists E1 to E4 alone: the probe, given or run, is what places beta-2 on E5.
  const hits = ranked.filter((hit) => hit.id !== "E5")
  const found = pointers("alpha beta-2", corpus, "full", hits)
  assert.deepEqual(found.places.map((place) => place.target), ["E5 page 1"])
  assert.deepEqual(pointers("alpha beta-2", corpus, "full", hits, ranked), found)
  assert.deepEqual(pointers("alpha beta-2", corpus, "full", hits, []).absent, ["beta-2"], "a given ranking is used as is")
})

test("an original comes before reasoning and a note is last: tool output, the conversation, thinking, then an archive note", () => {
  const tool = { id: "call-1", text: "alpha beta-2 output", layer: "tools" }, talk = { id: "E2", text: "alpha beta-2 said", layer: "conversation" }
  const think = { id: "E3", text: "alpha beta-2 reasoned", thinking: true }, note = { id: "E4#note", note: true, text: "alpha beta-2 concluded" }
  const query = "alpha beta-2", at = (corpus) => pointers(query, corpus, "thinking", search(query, corpus, MAX_SEARCH_HITS, "thinking"))
  const homes = [{ id: "E1", text: "alpha", thinking: true }, tool, talk, note]
  assert.deepEqual(at(homes).places.map((place) => [place.home, place.target]), [["tools", "call-1 page 1"], ["conversation", "E2 page 1"]])
  assert.deepEqual(at([{ id: "E1", text: "alpha", thinking: true }, note]).places.map((place) => place.target), ["catalog E4 page 1"])
  // Thinking ranks at every depth like a note: past the hit budget it is still found.
  const spoken = [{ id: "E1", text: "alpha", layer: "conversation" }, think]
  const found = pointers(query, spoken, "conversation", [{ id: "E1", page: 1, score: 1, snippet: "alpha" }])
  assert.equal(formatPointers(found), `- "beta-2" in model thinking (unverified) — recall id=E3 layer thinking page 1: alpha beta-2 reasoned`)
})

test("a page stands for every uncovered identifier it holds literally, only in that identifier's own best home", () => {
  const query = "alpha beta-2 gamma-3"
  const one = [{ id: "E1", text: "alpha", layer: "conversation" }, { id: "call-1", text: "alpha beta-2 and gamma-3 in one output", layer: "tools" }]
  assert.deepEqual(pointers(query, one, "conversation", search(query, one, MAX_SEARCH_HITS, "conversation")).places.map((place) => place.identifiers), [["beta-2", "gamma-3"]])
  // gamma-3's own best place is lower in this result: it keeps its line, and is not absorbed by the tool page.
  const corpus = [...one, { id: "E5", text: "alpha gamma-3 said", layer: "conversation" }]
  const hits = Array.from({ length: SEARCH_PAGE_HITS }, (_, at) => ({ id: "E1", page: at + 1, score: 1, snippet: "alpha", match: [0, 5] })).concat([{ id: "E5", page: 1, score: 0.5, snippet: "alpha gamma-3 said", match: [0, 5] }])
  const found = pointers(query, corpus, "conversation", hits)
  assert.deepEqual(found.places.map((place) => [place.identifiers, place.target, place.below]), [[["beta-2"], "call-1 page 1", false], [["gamma-3"], "E5 page 1", true], [["gamma-3"], "call-1 page 1", false]])
})

test("the rarest identifier gets its line first, at the page the query itself ranks best", () => {
  const corpus = [{ id: "E1", text: "alpha", layer: "conversation" }, { id: "c0", text: "alpha common-1 common-1 common-1", layer: "tools" }, { id: "c1", text: "alpha common-1", layer: "tools" }, { id: "c2", text: "alpha common-1", layer: "tools" }, { id: "r0", text: "alpha rare-1", layer: "tools" }]
  const found = pointers("alpha common-1 rare-1", corpus, "conversation", search("alpha common-1 rare-1", corpus, MAX_SEARCH_HITS, "conversation"))
  assert.deepEqual(found.places.map((place) => [place.identifiers, place.target]), [[["rare-1"], "r0 page 1"], [["common-1"], "c0 page 1"]])
})

test("four pointer lines at most: the identifiers past them are named, never dropped", () => {
  const names = ["one-1", "two-2", "three-3", "four-4", "five-5", "six-6"]
  const corpus = [{ id: "E1", text: "we discussed alpha at length", layer: "conversation" }, ...names.map((name, at) => ({ id: `c${at}`, text: `alpha ${name} detail`, layer: "tools" }))]
  const query = `alpha ${names.join(" ")}`
  const found = pointers(query, corpus, "conversation", search(query, corpus, MAX_SEARCH_HITS, "conversation"))
  assert.equal(found.places.length, POINTER_LINES)
  assert.deepEqual(found.rest, ["five-5", "six-6"])
  const lines = formatPointers(found).split("\n")
  assert.equal(lines.length, POINTER_LINES + 1)
  assert.equal(lines.at(-1), `- "five-5", "six-6" are archived too; narrow the query to them.`)
})

test("a bare number is no identifier for a pointer: counts, dates and line numbers all match one", () => {
  const corpus = [{ id: "E1", text: "alpha", layer: "conversation" }]
  assert.deepEqual(pointers("alpha 150816", corpus, "conversation", search("alpha 150816", corpus, MAX_SEARCH_HITS, "conversation")), none)
  assert.deepEqual(pointers("alpha 150816 zzz-typo", corpus, "conversation", []).absent, ["zzz-typo"])
})

test("a first page without a hit says where the exact identifiers are archived, or that none is", () => {
  const tool = [{ id: "call-1", text: "alpha beta-2 output", layer: "tools" }]
  const elsewhere = pointers("alpha beta-2", tool, "conversation", [])
  assert.equal(formatMiss(elsewhere), "No matching snippets. Where exact query identifiers appear:\n- \"beta-2\" in tool output — recall id=call-1 page 1: alpha beta-2 output")
  const corpus = [{ id: "E1", text: "alpha beta-2", layer: "conversation" }]
  const miss = pointers("gamma zzz-typo", corpus, "conversation", [])
  assert.deepEqual(miss, { ...none, absent: ["zzz-typo"] })
  assert.equal(formatMiss(miss), 'No matching snippets. "zzz-typo" appears on no archived page; try broader keywords.')
  assert.equal(formatMiss(miss, "E12"), 'No matching snippets. "zzz-typo" appears on no archived page in E12; try broader keywords.')
  assert.equal(formatMiss({ ...none, absent: ["zzz-typo", "yyy-typo"] }), 'No matching snippets. "zzz-typo", "yyy-typo" appear on no archived page; try broader keywords.')
  assert.equal(formatMiss(none), "No matching snippets. Try broader keywords or exact identifiers.")
})

test("a thinking page and a conversation page of one episode share its id: each is read for what it holds alone", () => {
  // The runtime names both documents after the episode, conversation first: only the layer tells them apart.
  const spoken = { id: "E1", text: "alpha beta-2", layer: "conversation" }, think = { id: "E1", text: "alpha gamma-3 reasoned", thinking: true }
  const shown = [{ id: "E1", page: 1, score: 1, snippet: "alpha beta-2" }]
  assert.deepEqual(pointers("alpha beta-2", [spoken, think], "conversation", shown), none, "an identifier the shown conversation page holds is shown, whatever its thinking page holds")
  const found = pointers("alpha beta-2 gamma-3", [spoken, think], "conversation", shown)
  assert.deepEqual(found.places.map((place) => [place.identifiers, place.target, place.home, place.below]), [[["gamma-3"], "E1 layer thinking page 1", "thinking", false]])
  // The same identifier on both pages: the layer asked for names its place first; a line
  // left over adds the other page, never the same page twice.
  const both = [spoken, { ...think, text: "alpha beta-2 reasoned" }, { id: "call-1", text: "alpha output", layer: "tools" }]
  const tool = [{ id: "call-1", page: 1, score: 1, snippet: "alpha output" }]
  const targets = (asked) => pointers("alpha beta-2", both, asked, tool).places.map((place) => [place.target, place.home])
  assert.deepEqual(targets("conversation"), [["E1 page 1", "conversation"], ["E1 layer thinking page 1", "thinking"]])
  assert.deepEqual(targets("thinking"), [["E1 layer thinking page 1", "thinking"], ["E1 page 1", "conversation"]])
})

const hit = (id, page, score, extra) => ({ id, page, score, snippet: "alpha", ...extra })
const label = (id) => `${id} — Title ${id}`
const episodeDocs = (ids) => ids.map((id) => ({ id, text: "alpha", layer: "conversation", episodes: [id] }))

test("the episode map lists an episode where its first hit appears, not where it is heaviest, and names one that comes back whole", () => {
  const ids = ["E1", "E2", "E3"], docs = episodeDocs(ids)
  const all = [hit("E2", 1, 9), ...Array.from({ length: 45 }, (_, at) => hit("E1", at + 1, 8 - at / 100)), hit("E2", 2, 1), hit("E2", 3, 1), hit("E3", 1, 1)]
  assert.equal(episodeMap(all, docs, new Map(ids.map((id) => [id, label(id)])), "alpha", "conversation"), [
    'Matches by episode, 49 in all (the 40 shown included). The same query inside one episode: recall episode=E2 query="alpha"',
    "- E2 — Title E2 — 3 hits, comes back whole",
    "- E1 — Title E1 — 45 hits, still capped",
    "- E3 — Title E3 — 1 hit, comes back whole",
  ].join("\n"))
  // An episode the catalog no longer labels prints as its id.
  assert.match(episodeMap(all, docs, new Map(), "alpha", "conversation"), /(^|\n)- E3 — 1 hit, comes back whole$/)
})

test("past the episode lines the tail counts what the list leaves out; a hit in two listed episodes counts in each, a copy in an unlisted one is no tail", () => {
  const ids = Array.from({ length: EPISODE_LINES + 2 }, (_, at) => `E${at + 1}`), shown = ids.slice(0, EPISODE_LINES), [x, y] = ids.slice(EPISODE_LINES)
  const docs = episodeDocs(ids)
  const catalog = new Map(ids.map((id) => [id, label(id)]))
  // The first eight hits introduce the listed episodes in ranking order; the fifth also lies in E3.
  const all = [...shown.map((id, at) => hit(id, 1, 100 - at, at === 4 ? { also: [{ id: "E3", page: 2 }] } : {})),
    // A copy of a listed episode's hit: its episode is unlisted, and it is no other-episode hit.
    hit("E1", 2, 1, { also: [{ id: x, page: 9 }] }),
    ...[x, y].flatMap((id) => [hit(id, 1, 1), hit(id, 2, 1)]),
    // A graduated note and a kept tail's original belong to no episode.
    hit("P1", 1, 1, { note: true, graduated: { session: "ses_a", end: 1 } }), hit("u9", 1, 1)]
  const map = episodeMap(all, [...docs, { id: "P1", text: "alpha", note: true }, { id: "u9", text: "alpha", layer: "tools" }], catalog, "alpha", "conversation")
  assert.deepEqual(map.split("\n"), [
    `Matches by episode, ${all.length} in all (the 40 shown included; a hit in several episodes counts in each). The same query inside one episode: recall episode=E1 query="alpha"`,
    `- ${label("E1")} — 2 hits, comes back whole`, `- ${label("E2")} — 1 hit, comes back whole`, `- ${label("E3")} — 2 hits, comes back whole`,
    ...shown.slice(3).map((id) => `- ${label(id)} — 1 hit, comes back whole`),
    "- and 4 hits in 2 other episodes; 2 hits outside every episode (narrow the query to reach them)",
  ])
  // Without the double count the counts add up, and the header says nothing about counting.
  const single = all.map((item) => item.also?.length === 1 && item.also[0].id === "E3" ? { ...item, also: undefined } : item)
  assert.match(episodeMap(single, docs, catalog, "alpha", "conversation").split("\n")[0], /^Matches by episode, \d+ in all \(the 40 shown included\)\. /)
})

test("when no listed episode comes back whole, the lead says so and still names one to narrow the query inside", () => {
  const all = [...Array.from({ length: 41 }, (_, at) => hit("E1", at + 1, 2)), ...Array.from({ length: 41 }, (_, at) => hit("E2", at + 1, 1))]
  assert.equal(episodeMap(all, episodeDocs(["E1", "E2"]), new Map(), "alpha", "conversation"), [
    'Matches by episode, 82 in all (the 40 shown included). No listed episode comes back whole—narrow the query inside one: recall episode=E1 query="alpha"',
    "- E1 — 41 hits, still capped", "- E2 — 41 hits, still capped",
  ].join("\n"))
})

test("a hit on no episode's page is outside every episode: no scope reaches it, so the map says to narrow instead", () => {
  const notes = [{ id: "P1", text: "alpha", note: true }, { id: "u9", text: "alpha", layer: "tools" }]
  assert.equal(episodeMap([hit("P1", 1, 2), hit("u9", 1, 1)], notes, new Map(), "alpha", "full"), "- 2 hits outside every episode (narrow the query to reach them)")
  assert.equal(episodeMap([hit("P1", 1, 1)], notes, new Map(), "alpha", "full"), "- 1 hit outside every episode (narrow the query to reach them)")
  assert.equal(episodeMap([hit("E1", 1, 1)], [], new Map(), "alpha", "conversation"), "- 1 hit outside every episode (narrow the query to reach them)", "a page the corpus no longer holds is outside too")
  assert.equal(episodeMap([], notes, new Map(), "alpha", "full"), "")
})

test("the lead echoes the query as the call takes it — escaped, on one line, up to a length — and names a layer that is not the default", () => {
  const docs = episodeDocs(["E1"]), lead = (query, layer) => episodeMap([hit("E1", 1, 1)], docs, new Map(), query, layer).split("\n")[0]
  assert.ok(lead('say "alpha"', "conversation").endsWith('recall episode=E1 query="say \\"alpha\\""'), lead('say "alpha"', "conversation"))
  assert.ok(lead("x".repeat(200), "conversation").endsWith(`recall episode=E1 query="${"x".repeat(200)}"`))
  assert.ok(lead("x".repeat(201), "conversation").endsWith("recall episode=E1 query=<the same query>"))
  assert.ok(lead("alpha\nbeta", "conversation").endsWith("recall episode=E1 query=<the same query>"))
  assert.ok(lead("alpha", "tools").endsWith('recall episode=E1 query="alpha" layer=tools'))
  assert.ok(lead("alpha", "full").endsWith('recall episode=E1 query="alpha" layer=full'))
})

test("a thinking hit counts in its thinking document's episodes, a conversation hit in the conversation's", () => {
  const docs = [{ id: "E1", text: "alpha", layer: "conversation", episodes: ["E1"] }, { id: "E1", text: "alpha", thinking: true, episodes: ["E7"] }]
  const map = (extra) => episodeMap([hit("E1", 1, 1, extra)], docs, new Map(), "alpha", "thinking")
  assert.equal(map({ thinking: true }), 'Matches by episode, 1 in all (the 40 shown included). The same query inside one episode: recall episode=E7 query="alpha" layer=thinking\n- E7 — 1 hit, comes back whole')
  assert.equal(map({}), 'Matches by episode, 1 in all (the 40 shown included). The same query inside one episode: recall episode=E1 query="alpha" layer=thinking\n- E1 — 1 hit, comes back whole')
})

test("a real search's map agrees with a scoped search: an episode's count is what the same query scoped to it returns, unbounded", () => {
  const page = (seed, hits) => Array.from({ length: 48 }, (_, at) => `${at % 4 < hits ? "alpha " : ""}${seed} line ${at} of the transcript: lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do\n`).join("")
  const docs = [
    { id: "E1", text: `${page("E1", 1)}${page("E1 again", 3)}${page("E1 last", 2)}`, layer: "conversation", episodes: ["E1"] },
    { id: "call-a", text: page("call a", 4), layer: "tools", episodes: ["E1"] }, { id: "call-b", text: page("call a", 4), layer: "tools", episodes: ["E1"] },
    { id: "E2", text: page("E2", 2), layer: "conversation", episodes: ["E2"] }, { id: "call-c", text: page("call a", 4), layer: "tools", episodes: ["E2"] },
    { id: "E3", text: `${page("E3", 2)}${page("E3 no hit", 0)}${page("E3 end", 1)}`, layer: "conversation", episodes: ["E3"] },
  ]
  const all = search("alpha", docs, Number.MAX_SAFE_INTEGER, "full")
  const map = episodeMap(all, docs, new Map(), "alpha", "full")
  // The three call documents are twins across E1 and E2: that hit counts in both, and the lead says so.
  assert.match(map.split("\n")[0], /^Matches by episode, \d+ in all \(the 40 shown included; a hit in several episodes counts in each\)\. The same query inside one episode: recall episode=E\d+ query="alpha" layer=full$/)
  for (const id of ["E1", "E2", "E3"]) {
    const scoped = search("alpha", docs.filter((doc) => doc.episodes?.includes(id)), Number.MAX_SAFE_INTEGER, "full")
    assert.ok(scoped.length > 1, `${id} has several pages`)
    assert.equal(map.split("\n").filter((line) => line.startsWith(`- ${id} — `)).join(), `- ${id} — ${scoped.length} hits, ${scoped.length <= MAX_SEARCH_HITS ? "comes back whole" : "still capped"}`)
  }
})

test("digits alone inside a longer identifier weigh nothing by themselves: a typo'd identifier is a clean miss", () => {
  const other = [{ id: "E1", text: "delta-7 was chosen, and 7 tests failed", layer: "conversation" }]
  const ids = (corpus) => search("gamma-7", corpus).map((hit) => hit.id)
  assert.deepEqual(ids(other), [], "another identifier's digits, or a bare count, are no evidence of gamma-7")
  assert.deepEqual(ids([{ ...other[0], text: "gamma needs a look" }]), ["E1"], "the word beside the digits is still a word")
  assert.deepEqual(ids([{ ...other[0], text: "delta-7 was set aside for gamma-7" }]), ["E1"], "the identifier whole carries its digits")
  assert.deepEqual(search("v0.35.0", [{ id: "E1", text: "bumped to 0.35", layer: "conversation" }]), [], "a version is exact: its digits alone match no other version")
  // A number the query gives alone names evidence like any word, beside an identifier or by itself.
  const bare = (query) => search(query, other).map((hit) => hit.id)
  assert.deepEqual(bare("issue 7"), ["E1"])
  assert.deepEqual(bare("gamma-7 7"), ["E1"])
  assert.deepEqual(incidentalOf("issue 7 gamma-7 v0.35.0 E7 ses_a1"), new Set(["0", "35"]), "a number the query gives alone is no incidental digit, wherever else it appears")
})

test("a word run is bounded: a blob of millions of one character is searched, never thrown on", () => {
  // V8's engine keeps a backtrack entry per character of a greedy run on its own stack: an
  // unbounded word regex throws past some four million two-byte characters. A run is read
  // in pieces, and the pieces of one run stay one word.
  const blob = "ж".repeat(4_500_000), documents = [{ id: "E1", text: `${blob} zebra` }, { id: "E2", text: "zebra zebra" }]
  assert.deepEqual(search("zebra", documents).map((hit) => hit.id), ["E2", "E1"], "the blob is a word to rank past, not a crash")
  assert.deepEqual(identifiersOf(`${blob}-v2`).map((needle) => needle.terms.at(-1)), ["v2"], "a query that is one still yields its identifier")
  // A CJK bigram across a piece boundary is a word of its page like any other: the long
  // page holds 字母, the short one its two characters apart, which alone would rank first.
  const head = "漢".repeat(1023)
  assert.deepEqual(search("字母", [{ id: "A", text: `${head}字母` }, { id: "B", text: "字。母" }]).map((hit) => hit.id), ["A", "B"], "the page holding the bigram ranks first")
})
