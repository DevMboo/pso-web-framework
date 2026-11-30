"""Unit tests (PSO Testing: Arrange, Act, Assert): the product rules that need no database: validation of the API shape and of paging."""

import pytest

from pso.problems import ProblemException
from pso_testing import assert_contains, assert_equals, assert_raises

from products.models import Product
from products.serializers import ProductSerializer
from products.services import page_of

VALID = {"sku": "KB-100", "name": "Keyboard", "price": "49.90"}


def test_a_valid_product_is_normalized() -> None:
    s = ProductSerializer(data={**VALID, "name": "  Keyboard  "})
    assert s.is_valid(), s.errors
    assert_equals({"sku": s.validated_data["sku"], "name": s.validated_data["name"], "price": f"{s.validated_data['price']:.2f}", "active": s.validated_data["active"]},
                  {"sku": "KB-100", "name": "Keyboard", "price": "49.90", "active": True})


@pytest.mark.parametrize(("field", "value"), [("sku", "kb 100"), ("name", ""), ("price", "-1")])
def test_an_invalid_value_is_refused_on_its_field(field: str, value: str) -> None:
    s = ProductSerializer(data={**VALID, field: value})
    assert not s.is_valid()
    assert_contains(list(s.errors), field)


def test_a_field_outside_the_contract_is_refused() -> None:
    s = ProductSerializer(data={**VALID, "internal": True})
    assert not s.is_valid()
    assert_contains(list(s.errors), "internal")


@pytest.mark.parametrize(("page", "size", "sort"), [(-1, 10, None), (0, 0, None), (0, 101, None), (0, 10, "price,sideways"), (0, 10, "colour")])
def test_invalid_paging_is_a_bad_request_problem(page: int, size: int, sort: str | None) -> None:
    with assert_raises(ProblemException) as caught:
        page_of(Product.objects.none(), page, size, sort)
    assert_equals(caught["error"].kind, "bad_request")
