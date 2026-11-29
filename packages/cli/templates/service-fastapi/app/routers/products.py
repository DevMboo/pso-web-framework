"""The products API. PSO authenticates every request (a valid bearer token); each route declares what it needs: reading products:read,
writing products:write. Business rules live in ProductService."""

import uuid

from fastapi import APIRouter, Depends, Query, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from pso_fastapi import require, session

from app.schemas.product import PageResponse, ProductRequest, ProductResponse
from app.services.product_service import ProductService

router = APIRouter(prefix="/products", tags=["products"])


def service(s: AsyncSession = Depends(session)) -> ProductService:
    return ProductService(s)


@router.post("", status_code=status.HTTP_201_CREATED, response_model_by_alias=True, dependencies=[Depends(require("products:write"))])
async def create(body: ProductRequest, request: Request, response: Response, svc: ProductService = Depends(service)) -> ProductResponse:
    created = await svc.create(body)
    response.headers["Location"] = f"{request.url.path}/{created.id}"
    return created


@router.get("", response_model_by_alias=True, dependencies=[Depends(require("products:read"))])
async def list_products(sku: str | None = None, name: str | None = None, active: bool | None = None, page: int = Query(0), size: int = Query(20),
                        sort: str | None = None, svc: ProductService = Depends(service)) -> PageResponse:
    return await svc.list(sku, name, active, page, size, sort)


@router.get("/{product_id}", response_model_by_alias=True, dependencies=[Depends(require("products:read"))])
async def find(product_id: uuid.UUID, svc: ProductService = Depends(service)) -> ProductResponse:
    return await svc.find(product_id)


@router.put("/{product_id}", response_model_by_alias=True, dependencies=[Depends(require("products:write"))])
async def update(product_id: uuid.UUID, body: ProductRequest, svc: ProductService = Depends(service)) -> ProductResponse:
    return await svc.update(product_id, body)


@router.delete("/{product_id}", status_code=status.HTTP_204_NO_CONTENT, dependencies=[Depends(require("products:write"))])
async def delete(product_id: uuid.UUID, svc: ProductService = Depends(service)) -> Response:
    await svc.delete(product_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
