"""Unit tests for versioned execution-plan step dispatch helpers."""
import pytest

from core.execution_plan_runner import build_replay_step, verify_plan_condition


def test_build_replay_step_maps_semantic_locator_and_legacy_coordinate():
    step = {
        "action": "tap",
        "args": {},
        "locator": {"resource_id": "com.demo:id/search", "text": "搜索"},
        "fallback": {"coordinates": {"x": 120, "y": 240}, "coordinate_space": "device_px"},
    }
    replay = build_replay_step(step)
    assert replay["kind"] == "tap"
    assert replay["resourceId"] == "com.demo:id/search"
    assert replay["text"] == "搜索"
    assert replay["x"] == 120 and replay["y"] == 240
    assert replay["coordinate_space"] == "device_px"


def test_build_replay_step_does_not_change_unspecified_coordinate_space():
    replay = build_replay_step({
        "action": "tap",
        "args": {},
        "locator": {},
        "fallback": {"coordinates": {"x": 10, "y": 20}},
    })
    assert replay["x"] == 10 and replay["y"] == 20
    assert "coordinate_space" not in replay


def test_build_replay_step_normalizes_system_launch_arguments():
    replay = build_replay_step({
        "action": "start_app",
        "args": {"package_name": "com.demo.app", "activity": ".Main"},
    })
    assert replay["kind"] == "start_app"
    assert replay["package"] == "com.demo.app"
    assert replay["activity"] == ".Main"


class FakeDevice:
    async def get_ui_state(self):
        return "", [
            {"text": "搜索结果", "visible": True},
            {"text": "隐藏文字", "visible": False},
        ]

    async def current_package(self):
        return "com.demo.app"


@pytest.mark.asyncio
async def test_text_present_verification_uses_visible_ui_elements():
    assert await verify_plan_condition(
        FakeDevice(), {"type": "text_present", "text": "搜索结果"}
    ) is True
    assert await verify_plan_condition(
        FakeDevice(), {"type": "text_present", "text": "不存在"}
    ) is False


@pytest.mark.asyncio
async def test_package_foreground_verification():
    assert await verify_plan_condition(
        FakeDevice(), {"type": "package_foreground", "package": "com.demo.app"}
    ) is True



@pytest.mark.asyncio
async def test_replay_step_ignores_class_name_only_and_uses_coordinates():
    from core.test_runner import _replay_step

    class Device:
        def __init__(self):
            self.tapped = None

        async def tap(self, x, y):
            self.tapped = ("image", x, y)

        async def tap_absolute(self, x, y):
            self.tapped = ("device", x, y)

        async def tap_element_by_class(self, class_name):
            raise AssertionError("ClassName must not be used as a standalone tap locator")

    logs = []
    async def emit(message):
        logs.append(message)

    device = Device()
    result = await _replay_step(
        device,
        {"kind": "tap", "className": "LinearLayout", "x": 625, "y": 2485, "coordinate_space": "device_px"},
        emit,
    )
    assert device.tapped == ("device", 625, 2485)
    assert result == "tap (625,2485)"
    assert any("忽略 ClassName=LinearLayout" in line for line in logs)
    assert any("使用坐标兜底" in line for line in logs)


@pytest.mark.asyncio
async def test_replay_step_uses_content_description_before_coordinate_fallback():
    from core.test_runner import _replay_step

    class Device:
        async def get_ui_state(self):
            return "", [{"index": 7, "contentDescription": "开始翻译", "visible": True}]

        async def tap_element(self, index):
            return f"Tapped element {index}"

        async def tap(self, x, y):
            raise AssertionError("coordinate fallback should not run after a unique match")

        async def tap_absolute(self, x, y):
            raise AssertionError("coordinate fallback should not run after a unique match")

    async def emit(_message):
        pass

    result = await _replay_step(Device(), {
        "kind": "tap", "contentDescription": "开始翻译", "x": 20, "y": 30,
    }, emit)
    assert result == "Tapped element 7"


@pytest.mark.asyncio
async def test_replay_step_falls_back_to_coordinates_when_content_description_is_missing():
    from core.test_runner import _replay_step

    class Device:
        def __init__(self):
            self.tapped = None

        async def get_ui_state(self):
            return "", []

        async def tap(self, x, y):
            self.tapped = ("image", x, y)

        async def tap_absolute(self, x, y):
            self.tapped = ("device", x, y)

    async def emit(_message):
        pass

    device = Device()
    result = await _replay_step(device, {
        "kind": "tap", "contentDescription": "开始翻译",
        "x": 20, "y": 30, "coordinate_space": "device_px",
    }, emit)
    assert result == "tap (20,30)"
    assert device.tapped == ("device", 20, 30)


def test_replay_step_uses_text_after_ambiguous_resource_id():
    from core.test_runner import _replay_step

    class Device:
        def __init__(self):
            self.calls = []

        async def tap_element_by_id(self, resource_id):
            self.calls.append(("id", resource_id))
            raise ValueError("Ambiguous resourceId locator: 3 visible candidates")

        async def tap_element_by_text(self, text):
            self.calls.append(("text", text))
            return "Tapped 千问"

    logs = []
    async def emit(message):
        logs.append(message)

    device = Device()
    result = await _replay_step(
        device,
        {"kind": "tap", "resourceId": "tab_item", "text": "千问", "x": 625, "y": 2485},
        emit,
    )
    assert result == "Tapped 千问"
    assert device.calls == [("id", "tab_item"), ("text", "千问")]
    assert any("Resource ID 定位未采用" in line for line in logs)



def test_tap_step_validation_requires_locator_for_element_first():
    from fastapi import HTTPException
    from routers.execution_plans import _validate_tap_step

    with pytest.raises(HTTPException) as exc:
        _validate_tap_step({
            "action": "tap", "executor": "deterministic",
            "force_coordinate": False, "locator": {}, "fallback": {},
        }, 1)
    assert exc.value.status_code == 422
    assert "控件定位条件" in exc.value.detail


def test_tap_step_validation_rejects_partial_fallback_coordinates():
    from fastapi import HTTPException
    from routers.execution_plans import _validate_tap_step

    with pytest.raises(HTTPException) as exc:
        _validate_tap_step({
            "action": "tap", "executor": "deterministic",
            "force_coordinate": False,
            "locator": {"resource_id": "com.demo:id/ok"},
            "fallback": {"coordinates": {"x": 10}},
        }, 2)
    assert exc.value.status_code == 422
    assert "同时填写" in exc.value.detail


def test_tap_step_validation_accepts_coordinate_first_and_requires_valid_xy():
    from fastapi import HTTPException
    from routers.execution_plans import _validate_tap_step

    _validate_tap_step({
        "action": "tap", "executor": "deterministic",
        "force_coordinate": True, "fallback": {"coordinates": {"x": 10, "y": 20}},
    }, 0)
    with pytest.raises(HTTPException) as exc:
        _validate_tap_step({
            "action": "tap", "executor": "deterministic",
            "force_coordinate": True, "fallback": {"coordinates": {"x": 10}},
        }, 0)
    assert exc.value.status_code == 422
    assert "X/Y" in exc.value.detail


def test_build_replay_step_merges_partial_fallback_coordinates_with_args():
    replay = build_replay_step({
        "action": "tap",
        "args": {"x": 30, "y": 40, "coordinate_space": "device_px"},
        "locator": {},
        "fallback": {"coordinates": {"x": 10}},
    })
    assert replay["x"] == 10
    assert replay["y"] == 40
    assert replay["coordinate_space"] == "device_px"


def test_build_replay_step_normalizes_legacy_tap_element_with_locator():
    replay = build_replay_step({
        "action": "tap_element",
        "args": {"index": 4},
        "locator": {"content_description": "开始翻译"},
        "fallback": {"coordinates": {"x": 120, "y": 240}, "coordinate_space": "device_px"},
    })
    assert replay["kind"] == "tap"
    assert replay["contentDescription"] == "开始翻译"
    assert replay["x"] == 120 and replay["y"] == 240


def test_build_replay_step_keeps_index_only_legacy_tap_element():
    replay = build_replay_step({
        "action": "tap_element",
        "args": {"index": 4},
        "locator": {},
        "fallback": {},
    })
    assert replay["kind"] == "tap_element"
    assert replay["index"] == 4


def test_build_replay_step_preserves_force_coordinate_flag():
    replay = build_replay_step({
        "action": "tap",
        "force_coordinate": True,
        "locator": {"resource_id": "com.demo:id/button"},
        "fallback": {"coordinates": {"x": 30, "y": 60}, "coordinate_space": "device_px"},
    })
    assert replay["force_coordinate"] is True
    assert replay["x"] == 30 and replay["y"] == 60


@pytest.mark.asyncio
async def test_replay_step_force_coordinate_skips_semantic_locator():
    from core.test_runner import _replay_step

    class Device:
        def __init__(self):
            self.tapped = None

        async def tap(self, x, y):
            self.tapped = ("image", x, y)

        async def tap_absolute(self, x, y):
            self.tapped = ("device", x, y)

        async def tap_element_by_id(self, resource_id):
            raise AssertionError("semantic lookup must be skipped")

        async def tap_element_by_text(self, text):
            raise AssertionError("semantic lookup must be skipped")

    logs = []
    async def emit(message):
        logs.append(message)

    device = Device()
    result = await _replay_step(device, {
        "kind": "tap", "force_coordinate": True,
        "resourceId": "com.demo:id/button", "text": "继续",
        "x": 30, "y": 60, "coordinate_space": "device_px",
    }, emit)
    assert device.tapped == ("device", 30, 60)
    assert result == "tap coordinate (30,60)"
    assert any("强制坐标点击" in line for line in logs)


@pytest.mark.asyncio
async def test_replay_step_force_coordinate_requires_coordinates():
    from core.test_runner import _replay_step

    class Device:
        async def tap_element_by_id(self, resource_id):
            raise AssertionError("must not fall back to UI lookup")

    async def emit(_message):
        pass

    with pytest.raises(ValueError, match="强制坐标点击"):
        await _replay_step(Device(), {
            "kind": "tap", "force_coordinate": True,
            "resourceId": "com.demo:id/button",
        }, emit)


def test_build_replay_step_swipe_keeps_coordinate_space_with_primary_args():
    replay = build_replay_step({
        "action": "swipe",
        "args": {
            "x1": 10, "y1": 20, "x2": 30, "y2": 40,
            "duration_ms": 650, "coordinate_space": "model_image_px",
        },
        "fallback": {
            "coordinates": {"x1": 110, "y1": 120, "x2": 130, "y2": 140, "duration_ms": 900},
            "coordinate_space": "device_px",
        },
    })

    # The primary gesture coordinates and their coordinate-space marker
    # must be resolved from the same source.
    assert (replay["x1"], replay["y1"], replay["x2"], replay["y2"]) == (10, 20, 30, 40)
    assert replay["duration_ms"] == 650
    assert replay["coordinate_space"] == "model_image_px"


def test_build_replay_step_swipe_ignores_fallback_coordinates():
    replay = build_replay_step({
        "action": "swipe",
        "args": {
            "x1": 10, "y1": 20, "x2": 30, "y2": 40,
            "duration_ms": 650, "coordinate_space": "device_px",
        },
        "fallback": {
            "coordinates": {"x1": 110, "y1": 120, "x2": 130, "y2": 140, "duration_ms": 900},
            "coordinate_space": "model_image_px",
        },
    })

    assert (replay["x1"], replay["y1"], replay["x2"], replay["y2"]) == (10, 20, 30, 40)
    assert replay["duration_ms"] == 650
    assert replay["coordinate_space"] == "device_px"

    fallback_only = build_replay_step({
        "action": "swipe",
        "args": {},
        "fallback": {
            "coordinates": {"x1": 1, "y1": 2, "x2": 3, "y2": 4},
            "coordinate_space": "device_px",
        },
    })
    assert not any(key in fallback_only for key in ("x1", "y1", "x2", "y2", "coordinate_space"))


def test_legacy_swipe_import_keeps_coordinates_only_in_args():
    import json
    from core.execution_plan import legacy_replay_to_plan

    steps, _warnings = legacy_replay_to_plan(json.dumps([{
        "kind": "swipe",
        "x1": 10, "y1": 20, "x2": 30, "y2": 40,
        "duration_ms": 500, "coordinate_space": "device_px",
    }]))
    step = steps[0]
    assert step["args"]["x1"] == 10
    assert step["args"]["duration_ms"] == 500
    assert step["fallback"] is None


def test_build_replay_step_maps_long_press_locator_and_fallback_coordinates():
    replay = build_replay_step({
        "action": "long_press",
        "args": {"duration_ms": 1250},
        "locator": {"resource_id": "com.demo:id/item"},
        "fallback": {
            "coordinates": {"x": 40, "y": 80},
            "coordinate_space": "device_px",
        },
    })
    assert replay["kind"] == "long_press"
    assert replay["resourceId"] == "com.demo:id/item"
    assert (replay["x"], replay["y"]) == (40, 80)
    assert replay["duration_ms"] == 1250
    assert replay["force_coordinate"] is False
    assert replay["coordinate_space"] == "device_px"


def test_legacy_coordinate_only_long_press_imports_as_coordinate_first():
    import json
    from core.execution_plan import legacy_replay_to_plan

    steps, _warnings = legacy_replay_to_plan(json.dumps([{
        "kind": "long_press",
        "x": 40, "y": 80,
        "duration_ms": 900,
        "coordinate_space": "device_px",
    }]))
    step = steps[0]
    assert step["action"] == "long_press"
    assert step["executor"] == "deterministic"
    assert step["force_coordinate"] is True
    assert step["fallback"]["coordinates"] == {"x": 40, "y": 80}
    assert step["args"]["duration_ms"] == 900


@pytest.mark.asyncio
async def test_replay_long_press_coordinate_first_skips_locator():
    from core.test_runner import _replay_step

    class Device:
        def __init__(self):
            self.calls = []

        async def long_press_absolute(self, x, y, duration_ms):
            self.calls.append(("coordinate", x, y, duration_ms))

        async def long_press_element_by_id(self, *_args):
            raise AssertionError("coordinate-first must skip semantic lookup")

    async def emit(_message):
        pass

    device = Device()
    result = await _replay_step(device, {
        "kind": "long_press", "force_coordinate": True,
        "resourceId": "com.demo:id/item", "x": 40, "y": 80,
        "duration_ms": 900, "coordinate_space": "device_px",
    }, emit)
    assert device.calls == [("coordinate", 40, 80, 900)]
    assert result == "long_press coordinate (40,80) for 900ms"


@pytest.mark.asyncio
async def test_replay_long_press_prefers_unique_semantic_locator():
    from core.test_runner import _replay_step

    class Device:
        def __init__(self):
            self.calls = []

        async def long_press_element_by_id(self, resource_id, duration_ms):
            self.calls.append(("locator", resource_id, duration_ms))
            return "Long-pressed target"

        async def long_press_absolute(self, *_args):
            raise AssertionError("coordinate fallback should not run after a locator match")

    async def emit(_message):
        pass

    device = Device()
    result = await _replay_step(device, {
        "kind": "long_press", "force_coordinate": False,
        "resourceId": "com.demo:id/item", "x": 40, "y": 80,
        "duration_ms": 900, "coordinate_space": "device_px",
    }, emit)
    assert device.calls == [("locator", "com.demo:id/item", 900)]
    assert result == "Long-pressed target"


@pytest.mark.asyncio
async def test_websocket_device_long_press_uses_stationary_swipe_rpc():
    from agent.ws_device import WebSocketDevice

    device = WebSocketDevice("test-device")
    calls = []

    async def fake_rpc(method, params, timeout=30.0):
        calls.append((method, params))

    device._rpc = fake_rpc
    await device.long_press_absolute(40, 80, 900)
    assert calls == [("swipe", {
        "startX": 40, "startY": 80,
        "endX": 40, "endY": 80,
        "duration": 900,
    })]
