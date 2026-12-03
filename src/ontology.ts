/**
 * med-lit-mcp's medical-literature ontology (spec: docs/ontology.md).
 *
 * Each entity type refines exactly one Simple Graph Builder type, so a med-lit graph can always
 * be read as a Simple Graph Builder graph by replacing each type with its parent.
 */

import { KeyError } from "./compat/py.ts";

export const ONTOLOGY_VERSION = "1";

// type: [Simple Graph Builder parent type, definition]
export const ENTITY_TYPES: Record<string, [string, string]> = {
  CONDITION: ["CONCEPT", "diseases, disorders, symptoms, diagnoses and other health states"],
  INTERVENTION: ["METHOD", "treatments, drugs, procedures, surgeries, therapies and programs delivered to people"],
  TECHNOLOGY: ["TOOL", "AI systems and models, software, devices and platforms"],
  METHOD: ["METHOD", "study designs, research and analytic methods, assessment instruments and scores"],
  GUIDELINE: ["DOCUMENT", "laws, regulations, clinical guidelines, reporting standards and policies"],
  DATASET: ["TOOL", "datasets, databases, registries and benchmarks"],
  CONCEPT: ["CONCEPT", "ideas, principles, and ethical, social or professional notions"],
  PERSON: ["PERSON", "named individuals such as researchers, clinicians or public figures"],
  ORGANIZATION: ["ORGANIZATION", "hospitals, universities, companies, agencies and professional bodies"],
  PLACE: ["PLACE", "countries, regions, and care or education settings as places"],
};

// The PICO/PCC element an entity plays in the study one article reports. A property of a
// mention, not of the entity: a condition can be the population in one study and an outcome
// in another.
export const MENTION_ROLES: Record<string, string> = {
  population: "who was studied",
  intervention: "what was done, given or evaluated (PICO)",
  comparator: "what it was compared against (PICO)",
  outcome: "what was measured as a result (PICO)",
  concept: "the phenomenon examined (PCC)",
  context: "the setting the study took place in",
};

export const TYPE_GUIDE = Object.entries(ENTITY_TYPES).map(([name, [, definition]]) => `${name} ${definition}`).join("; ");
export const ROLE_GUIDE = Object.entries(MENTION_ROLES).map(([name, definition]) => `${name}: ${definition}`).join("; ");

/** The Simple Graph Builder type a med-lit type refines. */
export function graphType(entityType: string): string {
  const entry = ENTITY_TYPES[entityType];
  if (!entry) throw new KeyError(entityType);
  return entry[0];
}

/** Types sharing a parent, where inconsistent typing can hide a duplicate. */
export function relatedTypes(entityType: string): string[] {
  const parent = graphType(entityType);
  return Object.entries(ENTITY_TYPES).filter(([, [other]]) => other === parent).map(([name]) => name);
}
