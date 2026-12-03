/** Repair concept groups in place, retaining the original search-engine repair policy. */
import { pyLen, pySplit, repr, squash } from "../compat/py.ts";
import { ConceptGroup, Question } from "./models.ts";
import { casefold } from "./semantics.ts";

function norm(term: string): string { return squash(casefold(term).replaceAll("-", " ").replaceAll("_", " ")); }

export const AGE_TERMS = new Set(["Infant, Newborn", "newborn", "newborns", "Infant", "infants", "Child, Preschool", "preschool children", "Child", "children", "Adolescent", "adolescents", "teenagers", "Young Adult", "young adults", "Adult", "adults", "Middle Aged", "Aged", "Aged, 80 and over", "older adult", "older adults", "older people", "elderly"].map(norm));
export const AGE_WORDS: Record<string, string[]> = { adult: ["adults", "adult"], aged: ["older adults", "aged", "elderly"], child: ["children", "child"], adolescent: ["adolescents", "adolescent"], infant: ["infants", "infant"], "young adult": ["young adults", "young adult"], "middle aged": ["middle aged"] };
export const GENERIC_TERMS = new Set(["patient", "patients", "people", "person", "persons", "individual", "individuals", "participant", "participants", "subject", "subjects", "human", "humans", "population", "populations"].map(norm));
export const MAX_TERM_WORDS = 6;
const WORD = "[\\p{L}\\p{N}_]";
const SENTENCE = new RegExp(`[();]|(?<!${WORD})or(?!${WORD})`, "iu");
const agePattern = [...AGE_TERMS].sort((a, b) => pyLen(b) - pyLen(a)).filter(term => !term.includes(",")).map(term => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
const AGE_WORDS_IN_TERM = new RegExp(`(?<!${WORD})(?:${agePattern})(?!${WORD})`, "u");

export function unsearchable(term: string): boolean { return pySplit(term).length > MAX_TERM_WORDS || SENTENCE.test(term); }
export function isAge(term: string): boolean { return AGE_TERMS.has(norm(term)); }
export function mentionsAge(term: string): boolean { return isAge(term) || AGE_WORDS_IN_TERM.test(norm(term)); }
export function isGeneric(term: string): boolean { return GENERIC_TERMS.has(norm(term)); }

export function repairQuestion(question: Question): [string[], string[]] {
  const notes: string[] = [];
  const unrepairable: string[] = [];
  for (const [name, block] of Object.entries(question.components)) {
    const moved: ConceptGroup[] = [];
    for (const group of block.groups) {
      const where = `${name}/${group.label}`;
      dropSentences(group, where, notes);
      const ages = takeAges(group);
      if (ages) {
        moved.push(ages);
        notes.push(`${where}: moved ${ages.allTerms().join(", ")} to an age group of its own`);
      }
      if (!group.freeTerms().some(term => !unsearchable(term))) unrepairable.push(where);
    }
    for (const ages of moved) mergeAgeGroup(block.groups, ages);
  }
  return [notes, unrepairable];
}

function remove(group: ConceptGroup, norms: Set<string>): void {
  group.synonyms = group.synonyms.filter(term => !norms.has(norm(term)));
  group.candidate_mesh = group.candidate_mesh.filter(term => !norms.has(norm(term)));
  group.resolved_mesh = group.resolved_mesh.filter(term => !norms.has(norm(term)));
  if (norms.has(norm(group.text)) && group.synonyms.length) group.text = group.synonyms.shift()!;
}

function dropSentences(group: ConceptGroup, where: string, notes: string[]): void {
  const long = group.freeTerms().filter(unsearchable);
  if (!long.length || long.length === group.freeTerms().length) return;
  remove(group, new Set(long.map(norm)));
  notes.push(`${where}: left out ${long.map(repr).join("; ")}, too long to match as a phrase`);
}

function takeAges(group: ConceptGroup): ConceptGroup | null {
  const terms = [...group.freeTerms(), ...group.candidate_mesh, ...group.resolved_mesh];
  if (!terms.some(isAge) || terms.every(mentionsAge)) return null;
  let words = group.freeTerms().filter(isAge);
  const candidate = group.candidate_mesh.filter(isAge);
  const resolved = group.resolved_mesh.filter(isAge);
  remove(group, new Set([...words, ...candidate, ...resolved].map(norm)));
  if (!words.length) words = [...candidate, ...resolved].flatMap(heading => AGE_WORDS[norm(heading)] ?? [norm(heading)]);
  words = [...new Set(words)];
  return new ConceptGroup({ label: "age", text: words[0], synonyms: words.slice(1), candidate_mesh: candidate, resolved_mesh: resolved });
}

function mergeAgeGroup(groups: ConceptGroup[], ages: ConceptGroup): void {
  const existing = groups.find(group => [...group.allTerms(), ...group.candidate_mesh].every(mentionsAge));
  if (!existing) {
    const labels = new Set(groups.map(group => casefold(group.label)));
    let label = "age";
    let number = 2;
    while (labels.has(label)) label = `age ${number++}`;
    ages.label = label;
    groups.push(ages);
    return;
  }
  const seen = new Set(existing.freeTerms().map(norm));
  existing.synonyms.push(...ages.freeTerms().filter(term => !seen.has(norm(term))));
  existing.candidate_mesh = [...new Set([...existing.candidate_mesh, ...ages.candidate_mesh])];
  existing.resolved_mesh = [...new Set([...existing.resolved_mesh, ...ages.resolved_mesh])];
}
