/** A product as the API returns it. Internal columns (version) never leave the service. */
export interface ProductResponse {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  /** exact decimal text, always with 2 decimals */
  price: string;
  active: boolean;
  /** UTC, ISO 8601 with milliseconds */
  createdAt: string;
  updatedAt: string;
}
