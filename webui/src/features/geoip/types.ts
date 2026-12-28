export type GeoIPStatus = {
  db_mtime: string;
  next_scheduled_update: string;
  as_category_checked_at?: string;
  as_category_update_failed?: boolean;
};

export type GeoIPLookupResult = {
  ip: string;
  region: string;
};

export type GeoIPBatchLookupResponse = {
  results: GeoIPLookupResult[];
};

export type GeoIPUpdateResponse = {
  status: string;
};
