import type { DocumentChunk } from '../src/document.js';
import { RETRIEVER_NAME, splitDocument } from '../src/retrieval.js';

/**
 * Measures Split: npm run bench:split
 *
 * One invented agreement and questions about it, each with the passage that
 * answers it. Questions are grouped by how they relate to the text:
 *
 *   same words   uses the document's own terms
 *   inflected    the same terms in another form
 *   heading      needs the heading above the passage to be understood
 *   paraphrase   says it in other words, sharing few or none
 *
 * The set is small and written by hand. It is for comparing retrievers and
 * catching regressions, not for predicting accuracy on other documents.
 */

const AGREEMENT: Array<[heading: string, passages: Record<string, string>]> = [
  ['1 Definitions', {
    affiliate: '"Affiliate" means any entity that controls, is controlled by, or is under common control with a party.',
    confidential: '"Confidential Information" means all non-public information disclosed by one party to the other, whether orally or in writing.',
  }],
  ['2 Services', {
    scope: 'The Supplier shall provide the hosting and support services described in Schedule A.',
    personnel: 'The Supplier shall assign qualified personnel and may replace them after notifying the Customer.',
    subcontract: 'The Supplier may engage subcontractors with the prior written approval of the Customer and remains responsible for their work.',
  }],
  ['3 Service levels', {
    uptime: 'The platform shall be available 99.9 percent of each calendar month, excluding scheduled maintenance.',
    credits: 'If availability falls below the target, the Customer receives a credit of 5 percent of the monthly fee for each full hour of downtime.',
    maintenance: 'Scheduled maintenance takes place on Sundays between 02:00 and 06:00 and is announced 72 hours ahead.',
    response: 'Critical incidents are answered within 30 minutes at any time of day. Other requests are answered within one business day.',
  }],
  ['4 Fees and payment', {
    fee: 'The monthly fee is EUR 4,200, exclusive of value added tax.',
    due: 'Invoices are payable within 45 days of receipt.',
    late: 'Overdue amounts bear interest at 1.5 percent per month.',
    increase: 'The Supplier may raise the fee once a year by no more than the consumer price index.',
    dispute: 'The Customer may withhold a disputed amount in good faith while the parties resolve the disagreement.',
  }],
  ['5 Data protection', {
    process: 'The Supplier processes personal data only on documented instructions from the Customer.',
    location: 'Customer data is stored in Frankfurt and Dublin and does not leave the European Union.',
    breach: 'The Supplier notifies the Customer of a personal data breach within 24 hours of becoming aware of it.',
    deletion: 'On expiry the Supplier returns all Customer data and erases remaining copies within 30 days.',
    encryption: 'Data is encrypted in transit with TLS 1.3 and at rest with AES-256.',
  }],
  ['6 Intellectual property', {
    ownership: 'Each party retains the rights it held before this agreement. Reports made for the Customer belong to the Customer.',
    licence: 'The Supplier grants the Customer a non-exclusive licence to use the platform for the term.',
  }],
  ['7 Liability', {
    cap: 'The total liability of either party in a contract year is limited to the fees paid in the preceding twelve months.',
    exclusion: 'Neither party is liable for lost profits or indirect damage.',
    insurance: 'The Supplier maintains professional indemnity cover of at least EUR 2,000,000.',
  }],
  ['8 Term and termination', {
    term: 'This agreement starts on 1 March 2026 and runs for three years.',
    renewal: 'It continues for further periods of one year unless a party objects 90 days before the end of the current one.',
    convenience: 'Either party may terminate at any time by giving six months written notice.',
    cause: 'A party may terminate immediately if the other commits a material breach and does not remedy it within 30 days.',
    insolvency: 'Either party may end the agreement at once if the other becomes insolvent or enters administration.',
  }],
  ['9 General', {
    law: 'This agreement is governed by the laws of Ireland, and the courts of Dublin have exclusive jurisdiction.',
    force: 'Neither party is responsible for delay caused by events beyond its reasonable control, such as flood, war or strikes.',
    assign: 'Neither party may transfer this agreement without the consent of the other.',
    notices: 'Notices are sent by registered post to the addresses on the first page.',
  }],
];

const QUERIES: Record<string, Array<[query: string, answer: string]>> = {
  'same words': [
    ['monthly fee', 'fee'], ['personal data breach', 'breach'], ['scheduled maintenance on Sundays', 'maintenance'], ['professional indemnity', 'insurance'],
    ['definition of Affiliate', 'affiliate'], ['non-exclusive licence', 'licence'], ['material breach', 'cause'], ['value added tax', 'fee'],
  ],
  inflected: [
    ['terminating with written notice', 'convenience'], ['how data gets encrypted', 'encryption'], ['notification of data breaches', 'breach'], ['renewing or continuing for further years', 'renewal'],
    ['approving a subcontractor', 'subcontract'], ['disputing an amount', 'dispute'], ['limits on liabilities', 'cap'], ['transferring the agreement', 'assign'],
  ],
  heading: [
    ['payment of invoices', 'due'], ['service level availability', 'uptime'], ['intellectual property rights in reports', 'ownership'], ['liability for lost profits', 'exclusion'],
    ['when does the term start', 'term'], ['data protection storage location', 'location'],
  ],
  paraphrase: [
    ['penalty for paying late', 'late'], ['where are the servers', 'location'], ['which country’s rules apply in court', 'law'], ['what happens during a natural disaster', 'force'],
    ['bankruptcy', 'insolvency'], ['compensation when the system is offline', 'credits'], ['can prices go up', 'increase'], ['what is kept secret', 'confidential'], ['how fast is an outage handled', 'response'], ['wiping our information afterwards', 'deletion'],
  ],
};

let order = 0;
const block = (chunk_id: string, type: 'heading' | 'paragraph', text: string, parent_id: string | null): DocumentChunk => ({
  chunk_id, type, text, parent_id, page_number: 1, reading_order: order++, bounding_box: { x: 0, y: 0, width: 1, height: 0.1 }, confidence: null,
  heading_level: type === 'heading' ? 1 : null, group_id: null, repeated_header_rows: 0, lines: [], items: null, ordered: null, table: null, form: null,
  links: null, asset: null, markdown_start: null, markdown_end: null,
});
const chunks = AGREEMENT.flatMap(([heading, passages]) => [
  block(heading, 'heading', heading, null), ...Object.entries(passages).map(([id, text]) => block(id, 'paragraph', text, heading)),
]);
const known = new Set(chunks.map((chunk) => chunk.chunk_id));

const rows: Array<{ group: string; queries: number; first: string; topThree: string; mrr: string }> = [];
const misses: string[] = [];
for (const [group, queries] of Object.entries(QUERIES)) {
  const ranks = queries.map(([query, answer]) => {
    if (!known.has(answer)) throw new Error(`No passage "${answer}"`);
    const rank = splitDocument(chunks, query, 25).findIndex((match) => match.chunk_id === answer) + 1;
    if (rank !== 1) misses.push(`${group}: "${query}" → ${answer} ${rank ? `ranked ${rank}` : 'not found'}`);
    return rank;
  });
  const share = (count: number) => (count / ranks.length).toFixed(2);
  rows.push({
    group, queries: ranks.length, first: share(ranks.filter((rank) => rank === 1).length), topThree: share(ranks.filter((rank) => rank >= 1 && rank <= 3).length),
    mrr: share(ranks.reduce((sum, rank) => sum + (rank ? 1 / rank : 0), 0)),
  });
}
console.log(`${RETRIEVER_NAME}, ${chunks.length} blocks`);
console.table(rows);
console.log(misses.join('\n'));

const large = Array.from({ length: 200 }, (_, copy) => chunks.map((chunk) => ({ ...chunk, chunk_id: `${copy}-${chunk.chunk_id}`, parent_id: chunk.parent_id && `${copy}-${chunk.parent_id}` }))).flat();
splitDocument(large, 'warm up', 8);
const started = performance.now();
for (let run = 0; run < 10; run += 1) splitDocument(large, 'terminating with written notice', 8);
console.log(`\n${large.length} blocks: ${((performance.now() - started) / 10).toFixed(0)} ms per query`);
