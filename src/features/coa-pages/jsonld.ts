import { evaluateCoaStatus } from "./catalog.js";
import type {
  CoaBatchRecord,
  CoaDatasetNode,
  CoaJsonLdGraph,
  CoaJsonLdOptions,
  CoaProductNode,
  CoaPropertyValue,
} from "./types.js";

/**
 * Builds a Schema.org `@graph` linking a laboratory `Dataset` and its
 * corresponding `Product` record via `subjectOf -> @id`.
 */
export function buildCoaJsonLdGraph(
  record: CoaBatchRecord,
  options: CoaJsonLdOptions,
): CoaJsonLdGraph {
  const status = evaluateCoaStatus(record);
  const datasetId = `${options.canonicalUrl}#coa-dataset`;

  const variableMeasured: CoaPropertyValue[] = [
    {
      "@type": "PropertyValue",
      name: "Overall COA Status",
      value: status,
    },
    ...record.cannabinoids.map((item) => ({
      "@type": "PropertyValue" as const,
      name: `${item.analyte} (${item.abbreviation})`,
      value: item.percentage,
      unitText: "percent",
    })),
    ...record.contaminants.map((row) => ({
      "@type": "PropertyValue" as const,
      name: `Contaminant Panel: ${row.label}`,
      value: row.status,
    })),
  ];

  const datasetNode: CoaDatasetNode = {
    "@type": "Dataset",
    "@id": datasetId,
    name: `Certificate of Analysis — ${record.productName} (${record.batchCode})`,
    description: record.notes,
    identifier: record.batchCode,
    url: options.canonicalUrl,
    datePublished: record.reportDate,
    creator: {
      "@type": "Organization",
      name: record.lab.name,
      identifier: record.lab.accreditation,
      address: {
        "@type": "PostalAddress",
        addressLocality: record.lab.city,
        addressRegion: record.lab.state,
      },
    },
    measurementTechnique: record.lab.measurementTechnique,
    variableMeasured,
    ...(options.storeUrl
      ? {
          isPartOf: {
            "@type": "WebSite" as const,
            url: options.storeUrl,
          },
        }
      : {}),
  };

  const productNode: CoaProductNode = {
    "@type": "Product",
    name: record.productName,
    sku: record.sku,
    identifier: record.batchCode,
    url: options.canonicalUrl,
    description: record.productSummary,
    subjectOf: {
      "@id": datasetId,
    },
  };

  return {
    "@context": "https://schema.org",
    "@graph": [datasetNode, productNode],
  };
}

/**
 * Serializes a COA JSON-LD graph safely for inline `<script type="application/ld+json">`
 * insertion, escaping `<`, `>`, `&`, and line/paragraph separators.
 */
export function serializeCoaJsonLd(graph: CoaJsonLdGraph): string {
  return JSON.stringify(graph)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}
