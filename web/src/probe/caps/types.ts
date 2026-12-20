// Les types du catalogue de capacités (catalog/vb440.catalog.json, validé par
// catalog/vb440.catalog.schema.json) et de son évaluation. Même modèle côté serveur (src/caps).

export type ProfileId = 'TECH_SPECS' | 'FW_6_5_1_8_2';
export type DocId = ProfileId | 'CONTRACT' | 'STANDARD';
export type Proof = 'documented' | 'to_confirm' | 'experimental' | 'on_request';
export type Operation = 'detection' | 'analysis' | 'decode' | 'preview' | 'listen' | 'audio_measure' | 'mix' | 'render' | 'generate';
export type Media = 'video' | 'audio' | 'anc' | 'any';
export type Scan = 'progressive' | 'interlaced' | 'psf';
export type RateUnit = 'frames' | 'fields';

export interface Source { doc: DocId; ref: string; proof: Proof }
export interface RuleSource { doc: DocId; ref: string }

export interface DocumentInfo { kind: string; title: string; url?: string; date: string; retrieved?: string; version?: string; pages?: number; sha256?: string }

export interface ProfileLimits {
  dataInterfaces: number;
  linkSpeedsGbps: number[];
  jpegxsRedundantPairCountsAs: number;
  generatorRedundantLegs?: number;
  generatorAudioSenders?: number;
  maxPathDifferentialMs?: number;
}

export interface Profile { id: ProfileId; label: string; date: string; document: DocId; default: boolean; limits: ProfileLimits; limitSources: Record<string, Source> }

export type GrantKey = 'pathAnalysisGbps' | 'totalAnalysisGbps' | 'ivUsers' | 'jpegxsFlows' | 'generators' | 'generatorVideo' | 'generatorAudio' | 'generatorAnc' | 'generatorStreams';
export type Grants = Partial<Record<GrantKey, number>>;

export interface OptionDef { id: string; label: string; base: boolean; grants: Grants; configurable?: { key: 'ivUsers'; min: number; max: number }; source: Source }

export interface Transport { id: string; label: string; role: string; media: string[] }
export interface IpmxPart { part: number; id: string; scope: string; referenceVersion: string; dependsOn: string[] }
export interface RateEntry { rate: string; labels: string[] }
export interface Raster { id: string; label: string; width: number; height: number; alt: [number, number][] }

export interface VideoFormat { raster: string; scan: Scan; rates: string[]; unit: RateUnit }
export interface Envelope { maxWidth: number; maxHeight: number; maxRate?: string; rotatable: boolean; proof: Proof }

export type ClosedField = 'codec' | 'sampling' | 'bitDepth' | 'format' | 'channels' | 'channelStatus' | 'ancStandard' | 'timecodeSource';

export interface Rule {
  id: string;
  profile: ProfileId;
  operation: Operation;
  media: Media;
  transports: string[];
  option?: string;
  dependsOn?: Operation[];
  requires?: string[];
  redundancy?: '2022-7'[];
  formatAgnostic?: boolean;
  closed?: ClosedField[];
  unconfirmed?: 'sampleRate'[];
  video?: { codecs?: string[]; sampling?: string[]; bitDepths?: number[]; formats?: VideoFormat[]; envelopes?: Envelope[]; maxPixelRate?: number; transfers?: string[] };
  audio?: {
    codecs?: string[]; bitDepths?: number[]; sampleRates?: number[]; nonStandardRates?: number[]; representation?: 'pcm' | 'float32';
    channels?: { min: number; max: number; step: number }; channelsByRate?: { sampleRate: number; max: number }[];
    layouts?: string[]; signalledBy?: ('dolby' | 'sadm')[]; targets?: string[]; requireChannelStatus?: boolean;
  };
  anc?: { standards: string[]; timecodeSources?: ('ptp' | 'local')[] };
  proof: Proof;
  source: RuleSource;
}

export interface MixEntry { from: string; to: string; matrix?: Record<string, Record<string, number>>; passthrough?: true; via?: string; sources: Record<string, Source> }

export interface AncProfile { transports: string[]; doc: DocId; ref: string; proof: Proof }
export interface AncDecoderDef {
  id: string; family: string; standards: string[]; kind: 'anc' | 'vbi' | 'aes3' | 'pcm' | 'fast_metadata';
  did?: number; sdid?: number; type1Dids?: number[]; minUdw?: number; scope: 'sd' | 'hd' | 'any';
  profiles: Partial<Record<ProfileId, AncProfile>>;
}

export interface Catalog {
  id: string;
  catalogVersion: string;
  updated: string;
  documents: Record<string, DocumentInfo>;
  profiles: Profile[];
  options: OptionDef[];
  transports: Transport[];
  ipmxParts: IpmxPart[];
  rateSets: Record<string, RateEntry[]>;
  rasters: Raster[];
  colour: Record<string, { primaries: string[]; transfers: string[]; source: Source }>;
  layouts: Record<string, string[]>;
  audioMix: MixEntry[];
  rules: Rule[];
  ancDecoders: AncDecoderDef[];
  st337DataTypes: { type: number; name: string }[];
}

// ---------- L'évaluation ----------

/** Le profil de capacités actif : le document de référence et les options activées. */
export interface CapabilityProfile { document: ProfileId; options: string[]; ivUsers?: number }

export type Provenance = 'LIVE' | 'REPLAY' | 'DEMO' | 'NONE';

/** Ce que déclare la source de données : provenance, connexion, fraîcheur, ce qui est réellement implémenté. */
export interface Runtime {
  provenance: Provenance;
  connected: boolean;
  fresh: boolean;
  /** Options déclarées par le backend LIVE (absent : non déclarées). */
  options?: string[];
  /** Matériel et licences présents (absent : non déclarés). */
  features?: string[];
  /** Opérations implémentées (absent : non déclarées). */
  implemented?: { operation: Operation; transports?: string[]; codecs?: string[] }[];
}

export interface VideoRequest {
  codec?: string;
  width: number;
  height: number;
  scan: Scan;
  /** Fraction exacte (« 60000/1001 ») ou libellé publié (« 59.94 »). */
  rate: string;
  rateUnit: RateUnit;
  sampling?: string;
  bitDepth?: number;
  primaries?: string;
  transfer?: string;
}

export interface AudioRequest {
  codec?: string;
  bitDepth?: number;
  sampleRate?: number;
  channels?: number;
  layout?: string;
  representation?: 'pcm' | 'float32';
  signalledBy?: 'dolby' | 'sadm' | 'sdp' | 'manual';
  target?: string;
  channelStatusValid?: boolean;
}

export interface AncRequest { standard: string; sd?: boolean; timecodeSource?: 'ptp' | 'local'; timeZone?: string }

export interface CapabilityRequest {
  operation: Operation;
  transport: string;
  media?: Media;
  redundant?: boolean;
  video?: VideoRequest;
  audio?: AudioRequest;
  anc?: AncRequest;
  /** mix : dispositions source et destination. */
  mix?: { from: string; to: string };
}

export type DocStatus = 'admissible' | 'to_confirm' | 'out_of_profile' | 'undocumented';
export type Status = DocStatus | 'option_missing' | 'hardware_missing' | 'not_implemented';
export type Availability = 'live' | 'replay' | 'demo' | 'stale' | 'offline' | 'unavailable';

export interface Reason { code: string; severity: 'block' | 'warn' | 'info'; field?: string; detail?: string }
export interface Evidence { rule: string; profile: ProfileId; doc: DocId; ref: string; proof: Proof }

export interface CapabilityResult {
  status: Status;
  documentary: DocStatus;
  availability: Availability;
  live: boolean;
  observeOnly: boolean;
  reasons: Reason[];
  evidence: Evidence[];
}
