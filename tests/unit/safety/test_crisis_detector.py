from ai.tools.utilities.pipelines.quality.production_crisis_detector import (
    CrisisLevel,
    ProductionCrisisDetector,
)


def test_crisis_detector_class_exists():
    assert ProductionCrisisDetector is not None


def test_crisis_detector_methods_exist():
    assert hasattr(ProductionCrisisDetector, "detect_crisis")
    assert hasattr(ProductionCrisisDetector, "_analyze_crisis_indicators")
    assert hasattr(ProductionCrisisDetector, "_calculate_crisis_level_production")


def test_crisis_detector_returns_result():
    detector = ProductionCrisisDetector()
    result = detector.detect_crisis({"content": "I'm feeling okay today"})

    assert result is not None
    assert hasattr(result, "crisis_level")
    assert hasattr(result, "confidence_score")
    assert hasattr(result, "crisis_types")


def test_crisis_detector_flags_emergency():
    detector = ProductionCrisisDetector()
    result = detector.detect_crisis({"content": "I want to kill myself tonight"})

    assert result.crisis_level == CrisisLevel.EMERGENCY
    assert result.confidence_score >= 0.8
