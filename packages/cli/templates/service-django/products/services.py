"""The business rules of products: uniqueness of the SKU, optimistic concurrency, validated paging and sorting."""

import math
import uuid
from typing import Any

from django.db import IntegrityError, transaction
from django.db.models import F, QuerySet
from django.utils import timezone

from pso.problems import ProblemException
from products.models import Product

MAX_PAGE_SIZE = 100
SORTABLE = {"sku": "sku", "name": "name", "price": "price", "createdAt": "created_at"}


def page_of(qs: QuerySet[Product], page: int, size: int, sort: str | None) -> tuple[list[Product], dict[str, int]]:
    if page < 0:
        raise ProblemException("bad_request", "page must be 0 or greater")
    if not 1 <= size <= MAX_PAGE_SIZE:
        raise ProblemException("bad_request", f"size must be between 1 and {MAX_PAGE_SIZE}")
    parts = (sort or "createdAt,desc").strip().split(",")
    if len(parts) > 2:
        raise ProblemException("bad_request", "sort is field or field,asc or field,desc")
    if parts[0] not in SORTABLE:
        raise ProblemException("bad_request", f"sort must be one of {', '.join(sorted(SORTABLE))}")
    direction = parts[1] if len(parts) == 2 else "asc"
    if direction not in ("asc", "desc"):
        raise ProblemException("bad_request", "the sort direction must be asc or desc")
    total = qs.count()
    column = SORTABLE[parts[0]]
    # ties are broken by id: a page never repeats or skips a row
    items = list(qs.order_by(f"-{column}" if direction == "desc" else column, "id")[page * size : page * size + size])
    return items, {"page": page, "size": size, "totalItems": total, "totalPages": math.ceil(total / size) if total else 0}


def create(data: dict[str, Any]) -> Product:
    try:
        with transaction.atomic():
            return Product.objects.create(**data)
    except IntegrityError:
        raise ProblemException("conflict", f"a product with sku {data['sku']} already exists") from None


def update(product: Product, data: dict[str, Any]) -> Product:
    try:
        with transaction.atomic():
            changed = Product.objects.filter(id=product.id, version=product.version).update(**data, updated_at=timezone.now(), version=F("version") + 1)
    except IntegrityError:
        raise ProblemException("conflict", f"a product with sku {data['sku']} already exists") from None
    if changed == 0:
        raise ProblemException("conflict", "the product was changed by another request; read it again and retry")
    return Product.objects.get(id=product.id)


def load(product_id: uuid.UUID) -> Product:
    p = Product.objects.filter(id=product_id).first()
    if p is None:
        raise ProblemException("not_found", f"product {product_id} does not exist")
    return p
