// Mock CRM / billing system. Everything here is fictional (".example" domains).
import type { Tier } from "@/lib/shared/types";

export interface MockCustomer {
  id: string;
  name: string;
  email: string;
  pin: string;
  company: string;
  role: string;
}

export interface MockSubscription {
  customerId: string;
  tier: Tier;
  billing: "monthly" | "annual" | "contract";
  seats: number;
  pricePerSeat: number;
  lastCharge: { date: string; amount: number; method: string };
  autoRenew: boolean;
}

export interface MockContract {
  customerId: string;
  status: "active" | "past_due" | "in_notice" | "expired";
  termStart: string;
  termEnd: string;
  csm?: string;
  uptimeByMonth?: Record<string, number>;
  notes?: string;
}

export const CUSTOMERS: MockCustomer[] = [
  { id: "cus_maya", name: "Maya Chen", email: "maya@lumenlabs.example", pin: "4821", company: "Lumen Labs", role: "Workspace owner" },
  { id: "cus_raj", name: "Raj Patel", email: "raj@northwind-freight.example", pin: "7390", company: "Northwind Freight", role: "IT director" },
  { id: "cus_sam", name: "Sam Okafor", email: "sam@tinycup.example", pin: "1156", company: "Tinycup Coffee", role: "Owner" },
  { id: "cus_lena", name: "Lena Duarte", email: "lena@helixbio.example", pin: "9034", company: "Helix Bio", role: "Ops lead" },
];

export const SUBSCRIPTIONS: Record<string, MockSubscription> = {
  cus_maya: {
    customerId: "cus_maya",
    tier: "pro",
    billing: "annual",
    seats: 6,
    pricePerSeat: 290,
    lastCharge: { date: "2026-11-20", amount: 1740, method: "Visa ending 4242" },
    autoRenew: true,
  },
  cus_raj: {
    customerId: "cus_raj",
    tier: "enterprise",
    billing: "contract",
    seats: 420,
    pricePerSeat: 0,
    lastCharge: { date: "2026-11-01", amount: 18900, method: "Bank transfer (net-30)" },
    autoRenew: false,
  },
  cus_sam: {
    customerId: "cus_sam",
    tier: "starter",
    billing: "monthly",
    seats: 3,
    pricePerSeat: 12,
    lastCharge: { date: "2026-11-22", amount: 36, method: "Mastercard ending 0005 (declined)" },
    autoRenew: true,
  },
  cus_lena: {
    customerId: "cus_lena",
    tier: "enterprise",
    billing: "contract",
    seats: 150,
    pricePerSeat: 0,
    lastCharge: { date: "2026-10-01", amount: 6750, method: "Bank transfer (net-30)" },
    autoRenew: false,
  },
};

export const CONTRACTS: Record<string, MockContract> = {
  cus_maya: { customerId: "cus_maya", status: "active", termStart: "2026-11-20", termEnd: "2027-11-19" },
  cus_raj: {
    customerId: "cus_raj",
    status: "in_notice",
    termStart: "2026-02-01",
    termEnd: "2027-01-31",
    csm: "Priya Natarajan",
    uptimeByMonth: { "2026-08": 99.99, "2026-09": 99.97, "2026-10": 99.82, "2026-11": 99.98 },
    notes: "Non-renewal notice received 2026-10-28.",
  },
  cus_sam: {
    customerId: "cus_sam",
    status: "past_due",
    termStart: "2026-11-22",
    termEnd: "2026-12-21",
    notes: "Payment failed 2026-11-22; 3 retries exhausted; grace period ends 2026-12-06.",
  },
  cus_lena: {
    customerId: "cus_lena",
    status: "expired",
    termStart: "2025-11-01",
    termEnd: "2026-10-31",
    csm: "Tomás Ibarra",
    notes: "Workspace read-only since 2026-11-01; deletion scheduled 2026-11-30.",
  },
};

/** "today" for the simulation, so eligibility windows stay stable for demos */
export const SIM_TODAY = "2026-11-28";

export const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
