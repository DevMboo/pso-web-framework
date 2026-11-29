"""The business rules of products: uniqueness of the SKU, optimistic concurrency, validated paging and sorting."""

import math
import uuid
from datetime import datetime, timezone

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm.exc import StaleDataError
from sqlalchemy.ext.asyncio import AsyncSession

from pso_fastapi import ProblemException

from app.models.product import Product
from app.schemas.product import PageResponse, ProductRequest, ProductResponse

MAX_PAGE_SIZE = 100
SORTABLE = {"sku": Product.sku, "name": Product.name, "price": Product.price, "createdAt": Product.created_at}


class ProductService:
    def __init__(self, session: AsyncSession) -> None:
        self.s = session

    async def create(self, r: ProductRequest) -> ProductResponse:
        now = datetime.now(timezone.utc)
        p = Product(id=uuid.uuid4(), sku=r.sku, name=r.name, description=r.description, price=r.price, active=True if r.active is None else r.active, created_at=now, updated_at=now)
        self.s.add(p)
        await self._commit(r.sku)
        return ProductResponse.model_validate(p)

    async def list(self, sku: str | None, name: str | None, active: bool | None, page: int, size: int, sort: str | None) -> PageResponse:
        if page < 0:
            raise ProblemException("bad_request", "page must be 0 or greater")
        if not 1 <= size <= MAX_PAGE_SIZE:
            raise ProblemException("bad_request", f"size must be between 1 and {MAX_PAGE_SIZE}")
        column, desc = _parse_sort(sort)
        q = select(Product)
        if sku:
            q = q.where(Product.sku == sku)
        if name:
            q = q.where(func.lower(Product.name).contains(name.lower(), autoescape=True))
        if active is not None:
            q = q.where(Product.active.is_(active))
        total = (await self.s.execute(select(func.count()).select_from(q.subquery()))).scalar_one()
        # ties are broken by id: a page never repeats or skips a row
        q = q.order_by(column.desc() if desc else column.asc(), Product.id.asc()).offset(page * size).limit(size)
        items = [ProductResponse.model_validate(p) for p in (await self.s.execute(q)).scalars()]
        return PageResponse(items=items, page=page, size=size, total_items=total, total_pages=math.ceil(total / size) if total else 0)

    async def find(self, product_id: uuid.UUID) -> ProductResponse:
        return ProductResponse.model_validate(await self._load(product_id))

    async def update(self, product_id: uuid.UUID, r: ProductRequest) -> ProductResponse:
        p = await self._load(product_id)
        p.sku, p.name, p.description, p.price = r.sku, r.name, r.description, r.price
        if r.active is not None:
            p.active = r.active
        p.updated_at = datetime.now(timezone.utc)
        await self._commit(r.sku)
        return ProductResponse.model_validate(p)

    async def delete(self, product_id: uuid.UUID) -> None:
        await self.s.delete(await self._load(product_id))
        await self.s.commit()

    async def _load(self, product_id: uuid.UUID) -> Product:
        p = await self.s.get(Product, product_id)
        if p is None:
            raise ProblemException("not_found", f"product {product_id} does not exist")
        return p

    async def _commit(self, sku: str) -> None:
        try:
            await self.s.commit()
        except StaleDataError:
            await self.s.rollback()
            raise ProblemException("conflict", "the product was changed by another request; read it again and retry") from None
        except IntegrityError:
            await self.s.rollback()
            raise ProblemException("conflict", f"a product with sku {sku} already exists") from None


def _parse_sort(sort: str | None):  # type: ignore[no-untyped-def]
    value = (sort or "createdAt,desc").strip()
    parts = value.split(",")
    if len(parts) > 2:
        raise ProblemException("bad_request", "sort is field or field,asc or field,desc")
    if parts[0] not in SORTABLE:
        raise ProblemException("bad_request", f"sort must be one of {', '.join(sorted(SORTABLE))}")
    direction = parts[1] if len(parts) == 2 else "asc"
    if direction not in ("asc", "desc"):
        raise ProblemException("bad_request", "the sort direction must be asc or desc")
    return SORTABLE[parts[0]], direction == "desc"
