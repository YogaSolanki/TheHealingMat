import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export type CouponDiscountType = 'percent' | 'fixed';

@Entity({ name: 'coupons' })
export class Coupon {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index({ unique: true })
  @Column({ unique: true })
  code: string;

  /** Display / generation label (often the assignee name once assigned). */
  @Column()
  userName: string;

  /**
   * Member who owns this coupon for referral/milestone credit.
   * null = open code with no owner attribution.
   * Anyone including the owner can redeem up to maxUses; owner use counts
   * toward the limit but does not create a self-referral.
   */
  @Column({ type: 'uuid', nullable: true })
  assignedUserId: string | null;

  /** Snapshot of the owner's referral code for admin display. */
  @Column({ type: 'varchar', nullable: true })
  assignedReferralCode: string | null;

  /** percent = % off, fixed = flat amount off in checkout currency (₹ or $) */
  @Column({ type: 'varchar', length: 20, default: 'fixed' })
  discountType: CouponDiscountType;

  @Column({ type: 'int', default: 0 })
  discountValue: number;

  /** Human label, e.g. "100 OFF" or "50% OFF" */
  @Column({ default: '' })
  discountLabel: string;

  /** Total redemptions allowed across all members (e.g. 1 or 10). */
  @Column({ type: 'int', default: 1 })
  maxUses: number;

  /** Successful checkouts that used this coupon. */
  @Column({ type: 'int', default: 0 })
  usageCount: number;

  /** Soft disable without deleting history. */
  @Column({ default: true })
  active: boolean;

  /**
   * Optional validity window start (UTC).
   * null = valid immediately (no start restriction).
   */
  @Column({ type: 'timestamptz', nullable: true })
  startsAt: Date | null;

  /**
   * Optional validity window end (UTC).
   * null = never expires.
   */
  @Column({ type: 'timestamptz', nullable: true })
  expiresAt: Date | null;

  /**
   * When set, redeemers must verify a work email on one of these domains
   * (corporate plan coupons). Empty / null = no domain restriction.
   */
  @Column({ type: 'simple-json', nullable: true })
  allowedDomains: string[] | null;

  /** Link to corporate_plans when this coupon was auto-created for a company plan. */
  @Column({ type: 'uuid', nullable: true })
  corporatePlanId: string | null;

  /**
   * Membership term this coupon applies to (3 / 6 / 12).
   * null = legacy / unrestricted (avoid for new admin coupons).
   */
  @Column({ type: 'int', nullable: true })
  planMonths: number | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
