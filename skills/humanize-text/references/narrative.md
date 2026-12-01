# Narrative patterns

Story-level tells for fiction, memoir, narrative essays and long case studies. They continue the catalog in [patterns.md](patterns.md) as §27–§33. The data comes from StoryScope (Russell, Rajendhran, Pham, Iyyer and Wieting, "StoryScope: Investigating idiosyncrasies in AI fiction", [arXiv:2604.03136](https://arxiv.org/abs/2604.03136), 2026). The authors compared 10,272 human short stories with versions written to the same prompt by Claude, DeepSeek, Gemini, GPT and Kimi. That is 61,608 stories of about 4,750 words each, scored on 304 narrative features.

## Why this layer exists

- Narrative choices alone (with every style feature removed) separated human from AI stories at 93.2% macro-F1. Adding style raised that only to 96.0%.
- After a professional-style line edit that removed cliché, redundant exposition and purple prose, detection fell by only 1.6 points (95.5% to 93.9%). Sentence-level fixes (§1–§26) leave the story's shape untouched.
- AI stories cluster together. Human stories are more spread out and rarer: the human version was the most unusual of the six in 57.8% of prompts.

So a story that still reads as machine-made after §1–§26 usually has a structural problem. The fix is in what happens and in what order, more than in the sentences.

## How to use these patterns

- **They are averages.** Gaps on a 1–5 scale run from 0.2 to 0.65, and every distribution overlaps. One flashback doesn't make a story human. One stated theme doesn't make it AI. Act when several §27–§33 tells appear together.
- **Length matters.** The features were measured on ~5,000-word stories. Under about 1,000 words, use only §27, §28 and §32.
- **Don't invert the table.** Don't add a fourth-wall break, a flashback or a subplot because humans use them more. Add one only where the story needs it.
- **Cut and reorder; don't invent.** You may delete a stated moral, move an existing scene, open on an existing line of dialogue, or swap a body cliché for the plain feeling. A new event, character, subplot, named reference or backstory is the writer's call. List those as suggestions and don't write them in.
- **Watch the "show, don't tell" trap.** Workshop advice and model training push toward showing emotion through the body. That is now an AI default (§28). Naming a feeling plainly is often the more human choice.

## G. Narrative construction

### 27. The story explains its own meaning

**Watch for:** the narrator states the lesson at the end ("She understood now that grief was just love with nowhere to go"); a closing paragraph that sums up what the journey meant; characters debating the theme in dialogue; every scene and image serving one obvious theme; the moral question named outright.

**Data:** the narrator comments on the theme in 77% of AI stories and 52% of human ones. Thematic explicitness averages 3.94 vs 3.28 (1–5). Dialogue serves philosophical debate in 59% vs 34%. Thematic unity: 4.74 vs 4.41.

**Problem:** The story doesn't trust the reader to infer anything. It is §2 (closers) and §3 (sayings that sound deep) at the scale of a whole story. Cut the stated lesson and end on the last concrete action or line of dialogue. Turn a debate scene back into people wanting things from each other. Leave one image or scene that doesn't point at the theme.

**Before:**
> Maria set the last box on the curb and looked back at the empty house. She realized that home had never been the walls. It had been the people, and she carried them with her wherever she went.

**After:**
> Maria set the last box on the curb. The neighbor's sprinkler came on, the way it had every evening for eleven years, and wet the cardboard.

(The sprinkler detail must come from the draft or the writer. If the draft has nothing, end on the box.)

### 28. Every emotion shown through the body

**Watch for:** fear as a tightening chest, grief as a hollow ache, anger as heat in the face, shock as cold spreading through the veins; no feeling is ever named; the same body parts (chest, throat, stomach, jaw) carry every emotion.

**Data:** emotion is conveyed mainly through the body in 81% of AI stories and 38% of human ones. Emotions are named plainly in 29% of human stories and 8% of AI ones. Depth of interior access: 3.93 vs 3.67.

**Problem:** Body-mapping every feeling is the model's version of "show, don't tell", applied everywhere. Mix the methods: name some feelings plainly ("He was afraid"), show some through what a character does or says, and keep at most a few body sensations where they matter. Sometimes leave a feeling unstated and unshown.

**Before:**
> Her chest tightened. A cold weight settled in her stomach as she read the letter, and her throat closed around words she couldn't say.

**After:**
> She read the letter twice. She was frightened, and then, worse, relieved.

(Only use a feeling the draft supports. If the draft doesn't say what she felt, keep one action and drop the body list.)

### 29. Sensory overload, smell and weather as mood

**Watch for:** a smell in nearly every scene (rain, ozone, petrichor, old paper, antiseptic, coffee); dense sensory description throughout; weather or light that mirrors a character's mood (rain at the funeral, sun at the reconciliation); detailed nature and ecology in a story not about them; an opening paragraph that sets up the room before anything happens.

**Data:** smell imagery appears in 82% of AI stories vs 57%. Setting as a mirror of inner states: 4.07 vs 3.58. Sensory density: 3.93 vs 3.66. Environmental emphasis: 3.21 vs 2.83. AI openings ground the reader in space more (2.33 vs 2.12 ordinal) and depict space at finer grain.

**Problem:** Sensory detail is spread evenly instead of placed where it matters. Cut most smells. Let the weather disagree with the mood or say nothing about it. Keep the one or two details per scene that a person in that scene would actually notice. If the opening is a paragraph of setting, start with the first thing that happens and move the setting in later.

### 30. One clean track to a tidy ending

**Watch for:** a single plotline with no subplots; each event causing the next with no loose ends; the protagonist resolving everything by their own choice; an ending where the character accepts, understands or forgives; a protagonist whose choices are plainly right; flat stakes that never escalate (see Claude under Model fingerprints).

**Data:** no subplots in 79% of AI stories vs 57%. Causal chain continuity: 4.20 vs 3.92. The protagonist's choice resolves the plot in 69% vs 46%. Resolution through internal understanding or acceptance: 47% vs 27%. The protagonist's choices are morally mixed in 59% of human stories vs 38% of AI ones. Where human stories do have subplots, they echo the main theme 42% of the time vs 21%.

**Problem:** Real stories are messier: outside events decide things, endings stay unresolved, the protagonist does something wrong and isn't punished or forgiven for it. Edits you can make without inventing: cut the closing paragraph where the character reaches acceptance and end before it; remove the narration that tells the reader the protagonist was right; let an existing loose thread stay loose rather than tying it off. Suggest to the writer, don't write in: a second thread, an outside event that forces the ending, a choice that costs the protagonist something.

### 31. Strict chronological order

**Watch for:** the story runs start to finish in order; backstory arrives in one block early on or in a single flashback paragraph; the reveal comes at the end of a straight line; nothing late in the story changes how earlier scenes read.

**Data:** human stories score higher on chronological discontinuity (2.40 vs 2.12), flashback or flash-forward use (2.58 vs 2.31), time jumps used to delay a reveal (1.96 vs 1.68), and how far a surprise forces the reader to reread earlier scenes (3.28 vs 2.95). Human stories also spread across more locations (1.34 vs 1.08).

**Problem:** The paper's example: a human mystery might open at the funeral and spiral back through decades; an AI one goes from first clue to grand reveal. Reordering existing scenes is an edit, not an invention, so you may do it: open on a later scene and fold back, move the backstory to the moment it changes the reader's view, or hold back a fact the draft gives too early. Check that every time marker still reads correctly after the move.

### 32. Vague allusions instead of named references

**Watch for:** "an old song her mother used to sing", "a line from a poem she half-remembered", "the famous painting", "like something out of a fairy tale"; no real brands, places, books, songs or people; a story that could take place anywhere.

**Data:** human stories name specific works and authors at about twice the AI rate (47% vs 24%). AI references are vague echoes 72% of the time vs 50%. Human stories mix named and vague references in 37% vs 16%.

**Problem:** Vague allusion sounds literary and commits to nothing. Name the song, the street, the brand, the book, but only when the writer has given you the name or it's already in the draft. Otherwise ask. Never make up a title, quote or place to fill the gap. This applies to essays and posts too: "a famous study" is §17 (borrowed authority) unless you can name it.

### 33. No awareness of the reader

**Watch for:** a narrator who never addresses the reader, never steps outside the story, never jokes with or warns the audience, in a piece whose voice would allow it (memoir, comic fiction, personal essays).

**Data:** direct reader address averages 0.28 in human stories vs 0.07 (ordinal). Fourth-wall breaks: 0.67 vs 0.39. Human stories also introduce the central character in dialogue more often; AI stories open on a physical description (52% vs 30%).

**Problem:** *Weak alone.* Most good fiction never addresses the reader, so don't add an aside to a story that doesn't want one. Act only when the draft's voice already leans toward the reader (a chatty narrator, a memoir) and then flattens: keep or restore the writer's asides rather than smoothing them out. If the central character is introduced with a paragraph of appearance, try opening on something they say or do that the draft already contains.

## Model fingerprints

These help if you know which model drafted the text or see a cluster of these patterns. Six-way attribution from narrative alone reached 68.4% macro-F1, so treat them as leanings, not proof.

| Model | Narrative habits (vs other sources) | What to check |
| --- | --- | --- |
| Claude | Flattest event escalation and least varied event types of any source; most uniform narrative voice; honors conventions rather than subverting them (62% vs 39–56%); favors epilogues and quiet endings; avoids dreams and visions | Do the stakes rise? Is there an epilogue that only reassures? Cut it. Is every scene the same temperature? |
| GPT | Gossip and rumor drive the plot (64% vs 44–55%); stories framed as looking back from years or decades later; ensemble casts; subverts expectations more (41% vs 27–36%); reconciliations left partial | A "years later, I still think about" frame that adds nothing; plot moved by what people heard rather than what they saw |
| Gemini | Tidiest endings and longest denouements; bleakest settings (88% tagged bleak and oppressive); siege or ordeal plots; mostly direct speech; character introduced by external description | Cut the denouement after the climax; a gray, oppressive setting by default |
| DeepSeek | Front-loads context other sources hold back; visible narrator; emotion through behavior; backstory interleaved evenly | Move early exposition to where it pays off (§31) |
| Kimi | The generic center of the AI cluster with few distinct habits; opens in medias res and introduces characters through action | The core §27–§32 tells |

Gemini, DeepSeek and Kimi are the most confused with each other. The five models are confused with one another far more often than with human writers.

## What the human stories did instead

A short list to steer suggestions, not a recipe to add. Human stories more often had: subplots that echo the theme; a protagonist whose choices are morally mixed; an ending that is ambiguous or decided by outside events; time jumps that hold back a reveal; a late reveal that changes how earlier scenes read; more dialogue relative to narration; more distinct places; feelings named plainly; specific named works, places and brands; and, in some voices, asides to the reader.
