/**
 * Augments Express's Request with the fields our auth middleware attaches:
 *  - userId/userEmail: set by `authenticate` after verifying the Supabase JWT.
 *  - the rest: set by `requireStore` from store_members and the store the app
 *    asked for (`X-Store-Id`).
 */
declare namespace Express {
  export interface StoreAccess {
    id: string;
    name: string;
    role: "owner" | "admin" | "worker";
  }

  export interface Request {
    userId?: string;
    userEmail?: string;
    /** The store this request is about. With "all stores", the first one. */
    storeId?: string;
    storeRole?: "owner" | "admin" | "worker";
    /** Holds the plan, scans, suppliers and catalog shared by all its stores. */
    accountId?: string;
    /** Stores to read from: one, or every store the person can open. */
    storeIds?: string[];
    /** Every open store this person can use. */
    access?: StoreAccess[];
  }
}
