"""The products API. PSO authenticates every request (a valid bearer token); each action declares what it needs: reading products:read,
writing products:write. Business rules live in products.services."""

from rest_framework import status, viewsets
from rest_framework.request import Request
from rest_framework.response import Response

from pso.problems import ProblemException
from pso_django.drf import require
from products import services
from products.models import Product
from products.serializers import ProductSerializer


class ProductViewSet(viewsets.ViewSet):
    lookup_value_regex = "[0-9a-fA-F-]{36}"

    def get_permissions(self):  # type: ignore[no-untyped-def]
        scope = "products:read" if self.action in ("list", "retrieve") else "products:write"
        return [require(scope)()]

    def list(self, request: Request) -> Response:
        qs = Product.objects.all()
        if sku := request.query_params.get("sku"):
            qs = qs.filter(sku=sku)
        if name := request.query_params.get("name"):
            qs = qs.filter(name__icontains=name)
        if (active := request.query_params.get("active")) is not None:
            qs = qs.filter(active=active.lower() == "true")
        try:
            page, size = int(request.query_params.get("page", 0)), int(request.query_params.get("size", 20))
        except ValueError:
            raise ProblemException("bad_request", "page and size must be integers") from None
        items, meta = services.page_of(qs, page, size, request.query_params.get("sort"))
        return Response({"items": ProductSerializer(items, many=True).data, **meta})

    def create(self, request: Request) -> Response:
        s = ProductSerializer(data=request.data)
        s.is_valid(raise_exception=True)
        p = services.create(s.validated_data)
        return Response(ProductSerializer(p).data, status=status.HTTP_201_CREATED, headers={"Location": f"{request.path}/{p.id}"})

    def retrieve(self, request: Request, pk: str) -> Response:
        return Response(ProductSerializer(services.load(pk)).data)

    def update(self, request: Request, pk: str) -> Response:
        p = services.load(pk)
        s = ProductSerializer(p, data=request.data)
        s.is_valid(raise_exception=True)
        return Response(ProductSerializer(services.update(p, s.validated_data)).data)

    def destroy(self, request: Request, pk: str) -> Response:
        services.load(pk).delete()
        return Response(status=status.HTTP_204_NO_CONTENT)
