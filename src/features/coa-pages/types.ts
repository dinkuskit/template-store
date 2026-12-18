export type CoaOverallStatus = "pass" | "fail";

export type ContaminantCategory =
  | "heavy-metals"
  | "pesticides"
  | "residual-solvents"
  | "microbials"
  | "mycotoxins";

export interface CoaLabMetadata {
  readonly name: string;
  readonly accreditation: string;
  readonly certificateNumber: string;
  readonly city: string;
  readonly state: string;
  readonly measurementTechnique: string;
}

export interface CannabinoidMeasurement {
  readonly analyte: string;
  readonly abbreviation: string;
  readonly percentage: number;
  readonly mgPerGram: number;
  readonly loqPercent: number;
}

export interface ContaminantTestRow {
  readonly category: ContaminantCategory;
  readonly label: string;
  readonly method: string;
  readonly limitLabel: string;
  readonly resultLabel: string;
  readonly status: CoaOverallStatus;
}

export interface CoaBatchRecord {
  readonly batchSlug: string;
  readonly batchCode: string;
  readonly productName: string;
  readonly sku: string;
  readonly productSummary: string;
  readonly sampleDate: string;
  readonly reportDate: string;
  readonly lab: CoaLabMetadata;
  readonly cannabinoids: readonly CannabinoidMeasurement[];
  readonly contaminants: readonly ContaminantTestRow[];
  readonly notes: string;
}

export interface CoaPropertyValue {
  readonly "@type": "PropertyValue";
  readonly name: string;
  readonly value: string | number;
  readonly unitText?: string;
}

export interface CoaOrganizationNode {
  readonly "@type": "Organization";
  readonly name: string;
  readonly identifier?: string;
  readonly address?: {
    readonly "@type": "PostalAddress";
    readonly addressLocality: string;
    readonly addressRegion: string;
  };
}

export interface CoaDatasetNode {
  readonly "@type": "Dataset";
  readonly "@id": string;
  readonly name: string;
  readonly description: string;
  readonly identifier: string;
  readonly url: string;
  readonly datePublished: string;
  readonly creator: CoaOrganizationNode;
  readonly measurementTechnique: string;
  readonly variableMeasured: readonly CoaPropertyValue[];
  readonly isPartOf?: {
    readonly "@type": "WebSite";
    readonly url: string;
  };
}

export interface CoaProductNode {
  readonly "@type": "Product";
  readonly name: string;
  readonly sku: string;
  readonly identifier: string;
  readonly url: string;
  readonly description: string;
  readonly subjectOf: {
    readonly "@id": string;
  };
}

export interface CoaJsonLdGraph {
  readonly "@context": "https://schema.org";
  readonly "@graph": readonly [CoaDatasetNode, CoaProductNode];
}

export interface CoaJsonLdOptions {
  readonly canonicalUrl: string;
  readonly storeUrl?: string;
}
