import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { randomBytes } from 'crypto';
import { DataSource, In, Repository } from 'typeorm';
import { CorporateDomainVerification } from '../corporate/corporate-domain-verification.entity';
import { User } from '../users/user.entity';
import { CouponRedemption } from './coupon-redemption.entity';
import { Coupon, type CouponDiscountType } from './coupon.entity';
import {
  AssignCouponDto,
  CreateCouponDto,
  GenerateCouponDto,
  UpdateCouponDto,
} from './dto/coupon.dto';

export type CouponLifecycleStatus =
  | 'active'
  | 'scheduled'
  | 'exhausted'
  | 'expired'
  | 'inactive'
  | 'assigned';

@Injectable()
export class CouponsService implements OnModuleInit {
  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
    @InjectRepository(Coupon)
    private readonly coupons: Repository<Coupon>,
    @InjectRepository(CouponRedemption)
    private readonly redemptions: Repository<CouponRedemption>,
    @InjectRepository(User)
    private readonly users: Repository<User>,
    @InjectRepository(CorporateDomainVerification)
    private readonly domainVerifications: Repository<CorporateDomainVerification>,
  ) {}

  async onModuleInit() {
    try {
      await this.dataSource.query(`
        ALTER TABLE "coupons"
        DROP COLUMN IF EXISTS "isPromotional"
      `);
    } catch {
      // Best-effort cleanup when synchronize is off.
    }
    try {
      await this.dataSource.query(`
        ALTER TABLE "coupons"
        ADD COLUMN IF NOT EXISTS "planMonths" integer
      `);
    } catch {
      // Production DBs may lack DDL rights; synchronize / migration covers this.
    }
    try {
      await this.dataSource.query(`
        ALTER TABLE "coupons"
        ADD COLUMN IF NOT EXISTS "startsAt" TIMESTAMPTZ
      `);
    } catch {
      // Production DBs may lack DDL rights; synchronize / migration covers this.
    }
  }

  async list() {
    const rows = await this.coupons.find({
      order: { createdAt: 'DESC' },
    });
    return rows.map((row) => this.toAdminCoupon(row));
  }

  async generate(dto: GenerateCouponDto) {
    const userName = dto.userName.trim().replace(/\s+/g, ' ');
    const discountType = dto.discountType;
    const discountValue = dto.discountValue;
    this.assertDiscount(discountType, discountValue);
    const maxUses = dto.maxUses ?? 1;
    this.assertMaxUses(maxUses);

    const discountLabel = this.buildDiscountLabel(discountType, discountValue);
    let code = this.buildCode(userName, discountType, discountValue);
    let attempts = 0;

    while (await this.coupons.exists({ where: { code } })) {
      attempts += 1;
      if (attempts > 12) {
        throw new ConflictException(
          'Unable to generate a unique coupon. Try again.',
        );
      }
      code = this.buildCode(userName, discountType, discountValue);
    }

    const planMonths = this.assertPlanMonths(dto.planMonths);
    const startsAt = this.parseOptionalDate(dto.startsAt, 'startsAt');
    const expiresAt = this.parseOptionalDate(dto.expiresAt, 'expiresAt');
    this.assertValidityWindow(startsAt, expiresAt);

    return {
      code,
      userName,
      discountType,
      discountValue,
      discountLabel,
      planMonths,
      maxUses,
      startsAt: startsAt?.toISOString() ?? null,
      expiresAt: expiresAt?.toISOString() ?? null,
    };
  }

  async create(dto: CreateCouponDto) {
    const userName = dto.userName.trim().replace(/\s+/g, ' ');
    const code = dto.code.trim().toUpperCase();
    const discountType = dto.discountType;
    const discountValue = dto.discountValue;
    this.assertDiscount(discountType, discountValue);
    const planMonths = this.assertPlanMonths(dto.planMonths);
    const maxUses = dto.maxUses ?? 1;
    this.assertMaxUses(maxUses);
    const startsAt = this.parseOptionalDate(dto.startsAt, 'startsAt');
    const expiresAt = this.parseOptionalDate(dto.expiresAt, 'expiresAt');
    this.assertValidityWindow(startsAt, expiresAt);

    const alreadyExists = await this.coupons.exists({ where: { code } });
    if (alreadyExists) {
      throw new ConflictException('This coupon code already exists.');
    }

    const discountLabel =
      dto.discountLabel.trim() ||
      this.buildDiscountLabel(discountType, discountValue);

    const coupon = this.coupons.create({
      code,
      userName,
      discountType,
      discountValue,
      discountLabel,
      planMonths,
      maxUses,
      usageCount: 0,
      active: true,
      startsAt,
      expiresAt,
      assignedUserId: null,
      assignedReferralCode: null,
      allowedDomains: null,
      corporatePlanId: null,
    });
    return this.toAdminCoupon(await this.coupons.save(coupon));
  }

  async getDetails(id: string) {
    const coupon = await this.requireCoupon(id);
    const redemptions = await this.redemptions.find({
      where: { couponId: id },
      order: { createdAt: 'DESC' },
    });
    const userIds = [...new Set(redemptions.map((row) => row.userId))];
    const users =
      userIds.length > 0
        ? await this.users.find({
            where: { id: In(userIds) },
            select: {
              id: true,
              fullName: true,
              referralCode: true,
              email: true,
              mobile: true,
            },
          })
        : [];
    const byId = new Map(users.map((user) => [user.id, user]));

    return {
      ...this.toAdminCoupon(coupon),
      uniqueUserCount: userIds.length,
      redemptions: redemptions.map((row) => {
        const user = byId.get(row.userId);
        return {
          id: row.id,
          userId: row.userId,
          fullName: user?.fullName?.trim() || 'Unknown member',
          referralCode: user?.referralCode ?? null,
          email: user?.email ?? null,
          mobile: user?.mobile ?? null,
          redeemedAt: row.createdAt.toISOString(),
        };
      }),
    };
  }

  findByCode(code: string) {
    const normalized = code.trim().toUpperCase();
    if (!normalized) return Promise.resolve(null);
    return this.coupons.findOne({ where: { code: normalized } });
  }

  /**
   * Coupons this member owns (admin-assigned). Shown so they can share the code.
   * Ownership ≠ redeemability — others redeem; owner gets referral credit.
   */
  async listMine(userId: string) {
    const rows = await this.coupons.find({
      where: { assignedUserId: userId },
      order: { createdAt: 'DESC' },
    });
    const now = Date.now();
    return rows
      .filter((row) => {
        if (!row.active) return false;
        if (row.usageCount >= row.maxUses) return false;
        if (row.startsAt && row.startsAt.getTime() > now) return false;
        if (row.expiresAt && row.expiresAt.getTime() <= now) return false;
        return true;
      })
      .map((row) => this.toMemberCoupon(row));
  }

  /**
   * Assign coupon ownership to one member. Uses limit is unchanged —
   * up to maxUses people can redeem; referral credit goes to the owner.
   */
  async assign(id: string, dto: AssignCouponDto) {
    const coupon = await this.requireCoupon(id);
    if (coupon.usageCount > 0) {
      throw new BadRequestException(
        'This coupon has already been used and cannot be reassigned.',
      );
    }
    if (this.isCorporateCoupon(coupon)) {
      throw new BadRequestException(
        'Corporate seat coupons cannot be assigned to individual members.',
      );
    }

    const referralCode = dto.referralCode.trim().toLowerCase();
    if (!referralCode) {
      throw new BadRequestException('Referral code is required.');
    }

    const user = await this.users.findOne({ where: { referralCode } });
    if (!user) {
      throw new NotFoundException('No member found with that referral code.');
    }

    coupon.assignedUserId = user.id;
    coupon.assignedReferralCode = user.referralCode;
    coupon.userName = user.fullName;
    return this.toAdminCoupon(await this.coupons.save(coupon));
  }

  async update(id: string, dto: UpdateCouponDto) {
    const coupon = await this.requireCoupon(id);
    if (dto.active != null) coupon.active = dto.active;
    if (dto.maxUses != null) {
      this.assertMaxUses(dto.maxUses);
      if (dto.maxUses < coupon.usageCount) {
        throw new BadRequestException(
          `maxUses cannot be less than current usage (${coupon.usageCount}).`,
        );
      }
      coupon.maxUses = dto.maxUses;
    }
    if (dto.startsAt !== undefined) {
      coupon.startsAt = this.parseOptionalDate(dto.startsAt, 'startsAt');
    }
    if (dto.expiresAt !== undefined) {
      coupon.expiresAt = this.parseOptionalDate(dto.expiresAt, 'expiresAt');
    }
    this.assertValidityWindow(coupon.startsAt, coupon.expiresAt);
    return this.toAdminCoupon(await this.coupons.save(coupon));
  }

  async remove(id: string) {
    const coupon = await this.requireCoupon(id);
    await this.coupons.remove(coupon);
    return { success: true };
  }

  /**
   * Validate a coupon can be applied by this member right now.
   * Always returns a generic error — never leak why it failed.
   */
  async assertRedeemable(
    coupon: Coupon,
    userId: string,
    options?: { verifiedEmail?: string | null },
  ) {
    const invalid = () => {
      throw new BadRequestException('Invalid coupon');
    };

    if (!coupon.active) invalid();
    const now = Date.now();
    if (coupon.startsAt && coupon.startsAt.getTime() > now) invalid();
    if (coupon.expiresAt && coupon.expiresAt.getTime() <= now) invalid();
    if (coupon.usageCount >= coupon.maxUses) invalid();

    const domains = (coupon.allowedDomains ?? [])
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean);
    if (domains.length > 0) {
      const email = options?.verifiedEmail?.trim().toLowerCase() ?? '';
      const at = email.lastIndexOf('@');
      const domain = at >= 0 ? email.slice(at + 1) : '';
      if (!email || !domain || !domains.includes(domain)) invalid();
      // One work email may redeem each corporate coupon only once
      // (other coupons from the same company remain available).
      if (await this.hasVerifiedEmailRedeemedCoupon(coupon.id, email)) {
        throw new BadRequestException(
          'This work email already redeemed this coupon.',
        );
      }
    }

    const alreadyUsed = await this.redemptions.exists({
      where: { couponId: coupon.id, userId },
    });
    if (alreadyUsed) invalid();

    return coupon;
  }

  /** True when this work email already redeemed this specific coupon. */
  async hasVerifiedEmailRedeemedCoupon(couponId: string, email: string) {
    const normalized = email.trim().toLowerCase();
    if (!normalized) return false;
    return this.redemptions.exists({
      where: { couponId, verifiedEmail: normalized },
    });
  }

  isCorporateCoupon(coupon: Coupon) {
    return Boolean(coupon.corporatePlanId) || (coupon.allowedDomains?.length ?? 0) > 0;
  }

  /** Create an open multi-use coupon for a corporate plan (not assigned to one member). */
  async createCorporatePlanCoupon(input: {
    companyName: string;
    planMonths: number;
    discountPercent: number;
    maxUses: number;
    allowedDomains: string[];
    corporatePlanId: string;
  }) {
    const discountType: CouponDiscountType = 'percent';
    const discountValue = Math.min(100, Math.max(0, Math.round(input.discountPercent)));
    this.assertDiscount(discountType, discountValue);
    this.assertMaxUses(input.maxUses);

    const userName = `${input.companyName} ${input.planMonths}M`.replace(/\s+/g, ' ').trim();
    const discountLabel = this.buildDiscountLabel(discountType, discountValue);
    let code = this.buildCode(userName, discountType, discountValue);
    let attempts = 0;
    while (await this.coupons.exists({ where: { code } })) {
      attempts += 1;
      if (attempts > 12) {
        throw new ConflictException(
          'Unable to generate a unique corporate coupon. Try again.',
        );
      }
      code = this.buildCode(userName, discountType, discountValue);
    }

    const coupon = this.coupons.create({
      code,
      userName,
      discountType,
      discountValue,
      discountLabel,
      planMonths: input.planMonths,
      maxUses: input.maxUses,
      usageCount: 0,
      active: true,
      startsAt: null,
      expiresAt: null,
      assignedUserId: null,
      assignedReferralCode: null,
      allowedDomains: input.allowedDomains
        .map((d) => d.trim().toLowerCase())
        .filter(Boolean),
      corporatePlanId: input.corporatePlanId,
    });
    return this.coupons.save(coupon);
  }

  /** Record a successful paid checkout that used this coupon. */
  async recordRedemption(input: {
    code: string | null | undefined;
    userId: string;
    paymentOrderId: string;
    verifiedEmail?: string | null;
  }) {
    const code = input.code?.trim();
    if (!code) return null;

    const coupon = await this.findByCode(code);
    if (!coupon) return null;

    const existing = await this.redemptions.findOne({
      where: { couponId: coupon.id, userId: input.userId },
    });
    if (existing) return existing;

    // Re-check limits at write time (race-safe enough for this volume).
    await this.assertRedeemable(coupon, input.userId, {
      verifiedEmail: input.verifiedEmail,
    });

    const redemption = await this.redemptions.save(
      this.redemptions.create({
        couponId: coupon.id,
        userId: input.userId,
        paymentOrderId: input.paymentOrderId,
        couponCode: coupon.code,
        verifiedEmail: input.verifiedEmail?.trim().toLowerCase() || null,
      }),
    );

    coupon.usageCount += 1;
    if (coupon.usageCount >= coupon.maxUses) {
      coupon.active = false;
    }
    await this.coupons.save(coupon);

    // If this coupon is owned by a member and the buyer has no referrer yet,
    // credit the owner as the referrer (milestone / rewards).
    await this.attributeReferralFromAssignedCoupon(coupon, input.userId);

    return redemption;
  }

  /**
   * Link buyer → coupon owner as referral only when buyer has no referrer yet.
   * Does not overwrite an existing referral.
   */
  private async attributeReferralFromAssignedCoupon(
    coupon: Coupon,
    buyerUserId: string,
  ) {
    const ownerId = coupon.assignedUserId;
    if (!ownerId || ownerId === buyerUserId) return;
    if (this.isCorporateCoupon(coupon)) return;

    const buyer = await this.users.findOne({ where: { id: buyerUserId } });
    if (!buyer) return;
    if (buyer.referredByUserId) return;

    buyer.referredByUserId = ownerId;
    await this.users.save(buyer);
  }

  async listRedemptionsForCoupon(couponId: string) {
    return this.redemptions.find({
      where: { couponId },
      order: { createdAt: 'DESC' },
    });
  }

  async requireValidDomainVerification(input: {
    userId: string;
    couponId: string;
    domainVerificationId: string;
  }) {
    const row = await this.domainVerifications.findOne({
      where: {
        id: input.domainVerificationId,
        userId: input.userId,
        couponId: input.couponId,
      },
    });
    if (!row || row.usedAt) {
      throw new BadRequestException(
        'Work email verification required for this coupon.',
      );
    }
    if (row.expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException(
        'Work email verification expired. Verify again.',
      );
    }
    return row;
  }

  async markDomainVerificationUsed(verificationId: string) {
    const row = await this.domainVerifications.findOne({
      where: { id: verificationId },
    });
    if (!row || row.usedAt) return;
    row.usedAt = new Date();
    await this.domainVerifications.save(row);
  }

  private async requireCoupon(id: string) {
    const coupon = await this.coupons.findOne({ where: { id } });
    if (!coupon) throw new NotFoundException('Coupon not found.');
    return coupon;
  }

  private lifecycleStatus(coupon: Coupon): CouponLifecycleStatus {
    const now = Date.now();
    if (!coupon.active && coupon.usageCount >= coupon.maxUses) {
      return 'exhausted';
    }
    if (!coupon.active) return 'inactive';
    if (coupon.expiresAt && coupon.expiresAt.getTime() <= now) {
      return 'expired';
    }
    if (coupon.usageCount >= coupon.maxUses) return 'exhausted';
    if (coupon.startsAt && coupon.startsAt.getTime() > now) {
      return 'scheduled';
    }
    if (coupon.assignedUserId) return 'assigned';
    return 'active';
  }

  private toAdminCoupon(coupon: Coupon) {
    return {
      id: coupon.id,
      code: coupon.code,
      userName: coupon.userName,
      assignedUserId: coupon.assignedUserId,
      assignedReferralCode: coupon.assignedReferralCode,
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      discountLabel: coupon.discountLabel,
      planMonths: coupon.planMonths,
      maxUses: coupon.maxUses,
      usageCount: coupon.usageCount,
      remainingUses: Math.max(0, coupon.maxUses - coupon.usageCount),
      active: coupon.active,
      startsAt: coupon.startsAt?.toISOString() ?? null,
      expiresAt: coupon.expiresAt?.toISOString() ?? null,
      status: this.lifecycleStatus(coupon),
      allowedDomains: coupon.allowedDomains ?? [],
      corporatePlanId: coupon.corporatePlanId,
      createdAt: coupon.createdAt.toISOString(),
      updatedAt: coupon.updatedAt.toISOString(),
    };
  }

  private toMemberCoupon(coupon: Coupon) {
    return {
      id: coupon.id,
      code: coupon.code,
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      discountLabel: coupon.discountLabel,
      planMonths: coupon.planMonths,
      maxUses: coupon.maxUses,
      usageCount: coupon.usageCount,
      startsAt: coupon.startsAt?.toISOString() ?? null,
      expiresAt: coupon.expiresAt?.toISOString() ?? null,
      requiresDomainVerification: this.isCorporateCoupon(coupon),
      allowedDomains: coupon.allowedDomains ?? [],
    };
  }

  private assertPlanMonths(planMonths: number) {
    if (![3, 6, 12].includes(planMonths)) {
      throw new BadRequestException(
        'Choose a plan: 3, 6, or 12 months.',
      );
    }
    return planMonths;
  }

  private parseOptionalDate(
    value: string | null | undefined,
    field: 'startsAt' | 'expiresAt',
  ) {
    if (value == null || value === '') return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException(`Invalid ${field} date.`);
    }
    return date;
  }

  private assertValidityWindow(
    startsAt: Date | null,
    expiresAt: Date | null,
  ) {
    if (startsAt && expiresAt && startsAt.getTime() >= expiresAt.getTime()) {
      throw new BadRequestException(
        'Expiry date must be after the start date.',
      );
    }
  }

  private assertMaxUses(maxUses: number) {
    if (!Number.isInteger(maxUses) || maxUses < 1) {
      throw new BadRequestException('maxUses must be at least 1.');
    }
  }

  private assertDiscount(
    discountType: CouponDiscountType,
    discountValue: number,
  ) {
    if (discountType === 'percent' && discountValue > 100) {
      throw new BadRequestException('Percent off cannot be more than 100.');
    }
  }

  private buildDiscountLabel(
    discountType: CouponDiscountType,
    discountValue: number,
  ) {
    if (discountType === 'percent') {
      return `${discountValue}% OFF`;
    }
    return `${discountValue} OFF`;
  }

  private buildCode(
    userName: string,
    discountType: CouponDiscountType,
    discountValue: number,
  ) {
    const name =
      userName
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '')
        .slice(0, 8) || 'USER';
    const unique = this.randomToken(3);
    const valuePart = String(discountValue);
    const typePart = discountType === 'percent' ? 'P' : '';
    return `${name}${unique}${valuePart}${typePart}`;
  }

  private randomToken(length: number) {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = randomBytes(length);
    let out = '';
    for (let i = 0; i < length; i += 1) {
      out += alphabet[bytes[i] % alphabet.length];
    }
    return out;
  }
}
