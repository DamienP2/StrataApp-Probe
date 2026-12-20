// Catalogue de capacités : source unique (catalog/vb440.catalog.json) pour l'interface, le
// serveur, l'API et les tests.
export * from './types';
export { catalog, checkCatalog, defaultProfile, effectiveOptions, limitsOf, loadCatalog, type Limits } from './catalog';
export { evaluateCapability } from './evaluate';
export { checkBudget, type BudgetInput, type BudgetResult, type PathBudget } from './budget';
export { ReservationPool, capacitiesOf, type Demand, type ReserveResult } from './reserve';
export { validateGenerator, type GeneratorCheck, type GeneratorPlan, type GeneratorSpec } from './generator';
export { mixBlock, mixMatrix, type MixMatrix } from './mix';
export { decodeAnc, type AncInput, type AncResult } from './anc';
export * from './rational';
export * from './client';
