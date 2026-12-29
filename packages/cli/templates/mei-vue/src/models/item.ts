/** The shape of a {{domain}} record as the orchestrator publishes it. Replace it with the contract of your domain (see `pso frontend:contracts`). */
export interface Item {
  id: string;
  name: string;
}

/** The records of one answer. `total` counts every record that exists, so the page can say when it shows only the first ones. */
export interface ItemList {
  items: Item[];
  total: number;
}
