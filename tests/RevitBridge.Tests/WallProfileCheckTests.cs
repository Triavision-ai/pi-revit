using System.Globalization;
using RevitBridge.Tools;
using Xunit;

namespace RevitBridge.Tests;

/// <summary>The Revit-free checks that decide whether Revit kept the profile a create_walls row asked for.</summary>
public class WallProfileCheckTests
{
    private const double Ft = 1 / 0.3048; // feet per metre
    private const double MmFt = 1 / 304.8;
    private const double Tol = WallProfileCheck.ToleranceFeet;

    private static readonly (double X, double Y, double Z)[] Gable =
        { (0, 0, 0), (10, 0, 0), (10, 0, 9), (5, 0, 14), (0, 0, 9) };

    private static ((double X, double Y, double Z), (double X, double Y, double Z))[] Segments(params (double X, double Y, double Z)[] closed)
        => closed.Select((p, i) => (p, closed[(i + 1) % closed.Length])).ToArray();

    // --- ZRange and tolerance

    [Fact]
    public void ZRange_of_mixed_values_is_lowest_and_highest()
        => Assert.Equal((-1.5, 7.0), WallProfileCheck.ZRange(new[] { 3.0, 7.0, -1.5, 0.0 }));

    [Fact]
    public void ZRange_of_nothing_is_rejected()
        => Assert.Throws<ArgumentException>(() => WallProfileCheck.ZRange(Array.Empty<double>()));

    [Fact]
    public void The_tolerance_is_two_millimetres()
        => Assert.Equal(2.0 / 304.8, Tol);

    [Fact]
    public void Exceeds_tolerance_treats_nan_as_exceeding()
    {
        Assert.False(WallProfileCheck.ExceedsTolerance(0));
        Assert.False(WallProfileCheck.ExceedsTolerance(Tol));
        Assert.True(WallProfileCheck.ExceedsTolerance(Tol * 1.01));
        Assert.True(WallProfileCheck.ExceedsTolerance(double.NaN));
        Assert.True(WallProfileCheck.ExceedsTolerance(double.PositiveInfinity));
    }

    [Fact]
    public void Values_match_within_tolerance_only_and_never_for_nan()
    {
        Assert.True(WallProfileCheck.ValuesMatch(5, 5 + 1.9 * MmFt));
        Assert.False(WallProfileCheck.ValuesMatch(5, 5 + 2.1 * MmFt));
        Assert.False(WallProfileCheck.ValuesMatch(5, 5 - 2.1 * MmFt));
        Assert.False(WallProfileCheck.ValuesMatch(5, double.NaN));
        Assert.False(WallProfileCheck.ValuesMatch(double.NaN, 5));
    }

    // --- Z containment

    [Fact]
    public void An_exact_range_is_contained()
        => Assert.Null(WallProfileCheck.DescribeZContainmentMismatch(0, 4.5 * Ft, 0, 4.5 * Ft));

    [Fact]
    public void A_larger_box_passes_on_each_side()
    {
        Assert.Null(WallProfileCheck.DescribeZContainmentMismatch(2, 10, 0, 10));   // lower only
        Assert.Null(WallProfileCheck.DescribeZContainmentMismatch(2, 10, 2, 14));   // higher only
        Assert.Null(WallProfileCheck.DescribeZContainmentMismatch(2, 10, -1, 14));  // both
    }

    [Fact]
    public void A_box_short_at_the_bottom_fails()
        => Assert.NotNull(WallProfileCheck.DescribeZContainmentMismatch(0, 10, 0.5, 10));

    [Fact]
    public void A_box_short_at_the_top_fails()
        => Assert.NotNull(WallProfileCheck.DescribeZContainmentMismatch(0, 10, 0, 9.5));

    [Fact]
    public void Only_the_base_wrong_is_reported_and_only_the_top_wrong_is_reported()
    {
        Assert.NotNull(WallProfileCheck.DescribeZContainmentMismatch(1, 5, 1 + 5 * MmFt, 5));
        Assert.NotNull(WallProfileCheck.DescribeZContainmentMismatch(1, 5, 1, 5 - 5 * MmFt));
    }

    [Fact]
    public void Exactly_at_tolerance_is_contained_and_just_beyond_is_not()
    {
        Assert.Null(WallProfileCheck.DescribeZContainmentMismatch(0, 10, Tol, 10));
        Assert.Null(WallProfileCheck.DescribeZContainmentMismatch(0, 10, 0, 10 - Tol));
        Assert.NotNull(WallProfileCheck.DescribeZContainmentMismatch(0, 10, Tol * 1.01, 10));
        Assert.NotNull(WallProfileCheck.DescribeZContainmentMismatch(0, 10, 0, 10 - Tol * 1.01));
    }

    [Fact]
    public void A_missing_measurement_is_not_contained()
    {
        Assert.NotNull(WallProfileCheck.DescribeZContainmentMismatch(0, 3, double.NaN, 3));
        Assert.NotNull(WallProfileCheck.DescribeZContainmentMismatch(0, 3, 0, double.NaN));
        Assert.NotNull(WallProfileCheck.DescribeZContainmentMismatch(0, 3, double.NaN, double.NaN));
    }

    [Fact]
    public void A_gable_cut_short_is_described_with_all_four_numbers_under_a_decimal_comma_culture()
    {
        var text = Under(() => WallProfileCheck.DescribeZContainmentMismatch(0, 14, 0, 9)!);

        Assert.Equal("The wall's Z extent 0.0000 to 9.0000 ft does not contain the requested Z range 0.0000 to 14.0000 ft.", text);
    }

    // --- Boundary deviation

    [Fact]
    public void An_identical_polygon_does_not_deviate()
        => Assert.Equal(0, WallProfileCheck.BoundaryDeviation(Gable, Segments(Gable)), 9);

    [Fact]
    public void The_same_boundary_starting_elsewhere_does_not_deviate()
    {
        var other = new[] { Gable[3], Gable[4], Gable[0], Gable[1], Gable[2] };

        Assert.Equal(0, WallProfileCheck.BoundaryDeviation(Gable, Segments(other)), 9);
    }

    [Fact]
    public void A_collinear_extra_point_on_the_actual_boundary_does_not_deviate()
    {
        var split = new[] { Gable[0], (5.0, 0.0, 0.0), Gable[1], Gable[2], Gable[3], Gable[4] };

        Assert.Equal(0, WallProfileCheck.BoundaryDeviation(Gable, Segments(split)), 9);
    }

    [Fact]
    public void A_collinear_extra_point_on_the_requested_polygon_does_not_deviate()
    {
        var split = new[] { Gable[0], (5.0, 0.0, 0.0), Gable[1], Gable[2], Gable[3], Gable[4] };

        Assert.Equal(0, WallProfileCheck.BoundaryDeviation(split, Segments(Gable)), 9);
    }

    [Fact]
    public void A_gable_cut_off_at_a_lower_height_is_detected_with_the_right_size()
    {
        // Apex cut off at Z 9 (the eaves): the actual boundary is the rectangle below the gable.
        var cut = new[] { Gable[0], Gable[1], Gable[2], Gable[4] };

        // The requested apex (5, 0, 14) is 5 ft above the nearest actual segment (Z 9 between the eaves).
        Assert.Equal(5.0, WallProfileCheck.BoundaryDeviation(Gable, Segments(cut)), 9);
    }

    [Fact]
    public void A_taller_wall_is_detected()
    {
        var tall = new[] { Gable[0], Gable[1], (10.0, 0.0, 12.0), (5.0, 0.0, 17.0), (0.0, 0.0, 12.0) };

        Assert.Equal(3.0, WallProfileCheck.BoundaryDeviation(Gable, Segments(tall)), 9);
    }

    [Fact]
    public void A_moved_corner_is_detected()
    {
        var moved = new[] { Gable[0], Gable[1], (10.0, 0.0, 6.0), Gable[3], Gable[4] };

        Assert.True(WallProfileCheck.ExceedsTolerance(WallProfileCheck.BoundaryDeviation(Gable, Segments(moved))));
    }

    [Fact]
    public void One_empty_side_is_infinite_and_both_empty_is_zero()
    {
        var none = Array.Empty<((double, double, double), (double, double, double))>();

        Assert.True(double.IsPositiveInfinity(WallProfileCheck.BoundaryDeviation(Gable, none)));
        Assert.True(double.IsPositiveInfinity(WallProfileCheck.BoundaryDeviation(Array.Empty<(double, double, double)>(), Segments(Gable))));
        Assert.Equal(0, WallProfileCheck.BoundaryDeviation(Array.Empty<(double, double, double)>(), none));
    }

    [Fact]
    public void Nan_input_does_not_pass_a_tolerance_check()
    {
        var bad = new[] { Gable[0], Gable[1], (double.NaN, 0.0, 9.0), Gable[3], Gable[4] };

        Assert.True(WallProfileCheck.ExceedsTolerance(WallProfileCheck.BoundaryDeviation(Gable, Segments(bad))));
        Assert.True(WallProfileCheck.ExceedsTolerance(WallProfileCheck.BoundaryDeviation(bad, Segments(Gable))));
    }


    // --- Off-plane reproducer (Revit 2027, millimetres), tolerance, shape decision and mutation gaps

    private static (double X, double Y, double Z) Mm(double x, double y, double z) => (x * MmFt, y * MmFt, z * MmFt);

    private static (double X, double Y, double Z)[] OffPlaneRequest() => new[]
    {
        Mm(40000, 39999.231, 500), Mm(40000, 40000, 2500), Mm(44000, 40000.769, 2500), Mm(44000, 39999.231, 500),
    };

    private static ((double X, double Y, double Z), (double X, double Y, double Z))[] OnePlane(double y)
        => Segments(Mm(40000, y, 500), Mm(40000, y, 2500), Mm(44000, y, 2500), Mm(44000, y, 500));

    [Fact]
    public void Accepted_off_plane_input_on_one_sketch_plane_deviates_but_stays_within_tolerance()
    {
        double deviation = WallProfileCheck.BoundaryDeviation(OffPlaneRequest(), OnePlane(40000.577));

        Assert.True(deviation > 1.0 * MmFt);
        Assert.False(WallProfileCheck.ExceedsTolerance(deviation));
    }

    [Fact]
    public void Off_plane_input_with_the_sketch_moved_a_further_two_millimetres_exceeds_the_tolerance()
    {
        double deviation = WallProfileCheck.BoundaryDeviation(OffPlaneRequest(), OnePlane(40000.577 + 2.0));

        Assert.True(WallProfileCheck.ExceedsTolerance(deviation));
    }

    [Fact]
    public void Shape_gable_with_matching_sketch_is_accepted()
        => Assert.Null(WallProfileCheck.DescribeShapeMismatch(Gable, Segments(Gable), 10));

    [Fact]
    public void Shape_gable_with_cut_off_sketch_is_a_sketch_problem()
    {
        var cut = new[] { Gable[0], Gable[1], Gable[2], Gable[4] };

        Assert.Equal(WallProfileCheck.SketchProblem(5), WallProfileCheck.DescribeShapeMismatch(Gable, Segments(cut), 10));
    }

    [Fact]
    public void Shape_gable_without_sketch_is_a_no_sketch_problem()
        => Assert.Equal(WallProfileCheck.NoSketchProblem(),
            WallProfileCheck.DescribeShapeMismatch(Gable, Array.Empty<((double, double, double), (double, double, double))>(), 10));

    [Fact]
    public void Shape_rectangle_without_sketch_needs_the_right_length()
    {
        var rect = new[] { (0.0, 0.0, 0.0), (6.0, 0.0, 0.0), (6.0, 0.0, 3.0), (0.0, 0.0, 3.0) };
        var none = Array.Empty<((double, double, double), (double, double, double))>();

        Assert.Null(WallProfileCheck.DescribeShapeMismatch(rect, none, 6));
        Assert.Equal(WallProfileCheck.RectangleLengthProblem(6, 5), WallProfileCheck.DescribeShapeMismatch(rect, none, 5));
        Assert.Equal(WallProfileCheck.RectangleLengthProblem(6, double.NaN), WallProfileCheck.DescribeShapeMismatch(rect, none, double.NaN));
    }

    [Fact]
    public void Shape_rectangle_with_a_deviating_sketch_is_a_sketch_problem()
    {
        var rect = new[] { (0.0, 0.0, 0.0), (6.0, 0.0, 0.0), (6.0, 0.0, 3.0), (0.0, 0.0, 3.0) };
        var shorter = new[] { (0.0, 0.0, 0.0), (6.0, 0.0, 0.0), (6.0, 0.0, 2.0), (0.0, 0.0, 2.0) };

        var problem = WallProfileCheck.DescribeShapeMismatch(rect, Segments(shorter), 6);

        Assert.Equal(WallProfileCheck.SketchProblem(1), problem);
    }

    [Fact]
    public void A_mono_pitch_quadrilateral_is_not_a_rectangle()
        => Assert.False(WallProfileCheck.IsRectangle(new[] { (0.0, 0.0, 0.0), (10.0, 0.0, 0.0), (10.0, 0.0, 6.0), (0.0, 0.0, 3.0) }, out _));

    [Fact]
    public void A_right_trapezoid_is_not_a_rectangle_from_either_starting_corner()
    {
        // Sloped edge as the closing edge (start 0) and, after a rotation of the list, as the third edge.
        var a = new[] { (0.0, 0.0, 0.0), (10.0, 0.0, 0.0), (10.0, 0.0, 5.0), (0.0, 0.0, 5.0) };
        var trapezoid = new[] { a[0], (10.0, 0.0, 0.0), (10.0, 0.0, 5.0), (4.0, 0.0, 5.0) };
        var rotated = new[] { trapezoid[1], trapezoid[2], trapezoid[3], trapezoid[0] };

        Assert.False(WallProfileCheck.IsRectangle(trapezoid, out _));
        Assert.False(WallProfileCheck.IsRectangle(rotated, out _));
    }

    [Fact]
    public void A_rectangle_along_the_y_axis_is_recognised_with_its_width()
    {
        var r = new[] { (3.0, 0.0, 0.0), (3.0, 7.0, 0.0), (3.0, 7.0, 4.0), (3.0, 0.0, 4.0) };

        Assert.True(WallProfileCheck.IsRectangle(r, out double width));
        Assert.Equal(7.0, width, 9);
    }

    [Fact]
    public void A_vertical_edge_that_moves_only_in_y_is_not_vertical()
    {
        var r = new[] { (0.0, 0.0, 0.0), (6.0, 0.0, 0.0), (6.0, 2.0, 4.0), (0.0, 2.0, 4.0) };

        Assert.False(WallProfileCheck.IsRectangle(r, out _));
    }

    [Fact]
    public void A_point_on_the_closing_edge_of_the_request_does_not_deviate()
    {
        // The closing edge runs from the last vertex (10,0,5) back to the first (0,0,0); the actual boundary has a split point on it.
        var triangle = new[] { (0.0, 0.0, 0.0), (10.0, 0.0, 0.0), (10.0, 0.0, 5.0) };
        var split = new[] { triangle[0], triangle[1], triangle[2], (5.0, 0.0, 2.5) };

        Assert.Equal(0, WallProfileCheck.BoundaryDeviation(triangle, Segments(split)), 9);
    }

    [Fact]
    public void A_deviation_in_y_is_detected_for_a_profile_along_the_y_axis_and_at_45_degrees()
    {
        var along = new[] { (0.0, 0.0, 0.0), (0.0, 10.0, 0.0), (0.0, 10.0, 5.0), (0.0, 0.0, 5.0) };
        // Move the whole far edge 3 ft further along Y.
        var stretched = new[] { along[0], (0.0, 13.0, 0.0), (0.0, 13.0, 5.0), along[3] };

        Assert.Equal(0, WallProfileCheck.BoundaryDeviation(along, Segments(along)), 9);
        Assert.Equal(3.0, WallProfileCheck.BoundaryDeviation(along, Segments(stretched)), 9);

        double s = Math.Sqrt(0.5);
        var diag = new[] { (0.0, 0.0, 0.0), (10 * s, 10 * s, 0.0), (10 * s, 10 * s, 5.0), (0.0, 0.0, 5.0) };
        var diagLong = new[] { diag[0], (13 * s, 13 * s, 0.0), (13 * s, 13 * s, 5.0), diag[3] };

        Assert.Equal(3.0, WallProfileCheck.BoundaryDeviation(diag, Segments(diagLong)), 9);
    }

    [Fact]
    public void A_zero_length_actual_segment_does_not_produce_nan()
    {
        var withPoint = Segments(Gable).Append(((5.0, 0.0, 0.0), (5.0, 0.0, 0.0))).ToArray();

        double deviation = WallProfileCheck.BoundaryDeviation(Gable, withPoint);

        Assert.False(double.IsNaN(deviation));
        Assert.Equal(0, deviation, 9);
    }

    // --- Rectangle

    [Fact]
    public void A_rectangle_is_recognised_in_both_windings_and_from_any_corner()
    {
        var r = new[] { (0.0, 0.0, 1.0), (6.0, 0.0, 1.0), (6.0, 0.0, 4.0), (0.0, 0.0, 4.0) };

        for (int shift = 0; shift < 4; shift++)
        {
            var forward = Enumerable.Range(0, 4).Select(i => r[(i + shift) % 4]).ToArray();
            var backward = forward.Reverse().ToArray();

            Assert.True(WallProfileCheck.IsRectangle(forward, out double w1));
            Assert.Equal(6.0, w1, 9);
            Assert.True(WallProfileCheck.IsRectangle(backward, out double w2));
            Assert.Equal(6.0, w2, 9);
        }
    }

    [Fact]
    public void A_rectangle_at_a_plan_angle_is_recognised_with_its_width()
    {
        var r = new[] { (0.0, 0.0, 0.0), (3.0, 4.0, 0.0), (3.0, 4.0, 2.0), (0.0, 0.0, 2.0) };

        Assert.True(WallProfileCheck.IsRectangle(r, out double width));
        Assert.Equal(5.0, width, 9);
    }

    [Fact]
    public void A_gable_a_trapezoid_and_wrong_vertex_counts_are_not_rectangles()
    {
        Assert.False(WallProfileCheck.IsRectangle(Gable, out _));
        Assert.False(WallProfileCheck.IsRectangle(new[] { (0.0, 0.0, 0.0), (10.0, 0.0, 0.0), (8.0, 0.0, 5.0), (2.0, 0.0, 5.0) }, out _));
        Assert.False(WallProfileCheck.IsRectangle(new[] { (0.0, 0.0, 0.0), (10.0, 0.0, 0.0), (10.0, 0.0, 5.0) }, out _));
        Assert.False(WallProfileCheck.IsRectangle(new[] { (0.0, 0.0, 0.0), (10.0, 0.0, 0.0), (10.0, 0.0, 5.0), (0.0, 0.0, 5.0), (0.0, 0.0, 2.0) }, out _));
    }

    [Fact]
    public void A_slanted_rectangle_is_not_a_rectangle()
    {
        var slanted = new[] { (0.0, 0.0, 0.0), (10.0, 0.0, 0.0), (11.0, 0.0, 5.0), (1.0, 0.0, 5.0) };
        var tilted = new[] { (0.0, 0.0, 0.0), (10.0, 0.0, 0.5), (10.0, 0.0, 5.5), (0.0, 0.0, 5.0) };

        Assert.False(WallProfileCheck.IsRectangle(slanted, out _));
        Assert.False(WallProfileCheck.IsRectangle(tilted, out _));
    }

    [Fact]
    public void A_flat_or_nan_quadrilateral_is_not_a_rectangle()
    {
        Assert.False(WallProfileCheck.IsRectangle(new[] { (0.0, 0.0, 0.0), (10.0, 0.0, 0.0), (10.0, 0.0, 0.0), (0.0, 0.0, 0.0) }, out _));
        Assert.False(WallProfileCheck.IsRectangle(new[] { (0.0, 0.0, 0.0), (double.NaN, 0.0, 0.0), (10.0, 0.0, 5.0), (0.0, 0.0, 5.0) }, out _));
    }

    // --- Failure messages, under a decimal-comma culture

    private static string Under(Func<string> build)
    {
        var saved = CultureInfo.CurrentCulture;
        try
        {
            CultureInfo.CurrentCulture = new CultureInfo("fr-FR");
            return build();
        }
        finally { CultureInfo.CurrentCulture = saved; }
    }

    private const string Prefix = "The created wall does not match the requested profile (wall type 123456): ";
    private const string Suffix = " The wall was rolled back.";

    [Fact]
    public void Still_connected_message_text()
        => Assert.Equal(Prefix + "The wall is still tied to a top level instead of having an unconnected height." + Suffix,
            Under(() => WallProfileCheck.FailureMessage(123456, WallProfileCheck.StillConnectedProblem())));

    [Fact]
    public void Parameter_message_text()
        => Assert.Equal(Prefix + "The unconnected height is 3.5000 ft after regeneration, but 4.2500 ft was requested." + Suffix,
            Under(() => WallProfileCheck.FailureMessage(123456, WallProfileCheck.ParameterProblem("The unconnected height", 4.25, 3.5))));

    [Fact]
    public void Parameter_message_with_nan_says_unavailable_not_nan()
    {
        var text = Under(() => WallProfileCheck.FailureMessage(123456, WallProfileCheck.ParameterProblem("The base offset", 1.5, double.NaN)));

        Assert.Equal(Prefix + "The base offset is unavailable ft after regeneration, but 1.5000 ft was requested." + Suffix, text);
        Assert.DoesNotContain("NaN", text);
    }

    [Fact]
    public void No_bounding_box_message_text()
        => Assert.Equal(Prefix + "Revit returned no bounding box for the wall, so its Z extent cannot be confirmed." + Suffix,
            Under(() => WallProfileCheck.FailureMessage(123456, WallProfileCheck.NoBoundingBoxProblem())));

    [Fact]
    public void Z_extent_message_text()
        => Assert.Equal(Prefix + "The wall's Z extent 0.0000 to 9.0000 ft does not contain the requested Z range 0.5000 to 14.2500 ft." + Suffix,
            Under(() => WallProfileCheck.FailureMessage(123456, WallProfileCheck.DescribeZContainmentMismatch(0.5, 14.25, 0, 9)!)));

    [Fact]
    public void Sketch_message_text_for_a_finite_and_an_infinite_deviation()
    {
        Assert.Equal(Prefix + "The profile sketch deviates from the requested boundary by up to 5.0000 ft." + Suffix,
            Under(() => WallProfileCheck.FailureMessage(123456, WallProfileCheck.SketchProblem(5))));

        var infinite = Under(() => WallProfileCheck.FailureMessage(123456, WallProfileCheck.SketchProblem(double.PositiveInfinity)));
        Assert.Equal(Prefix + "The profile sketch cannot be compared with the requested boundary." + Suffix, infinite);
        Assert.DoesNotContain("Infinity", infinite);
        Assert.DoesNotContain("NaN", Under(() => WallProfileCheck.FailureMessage(123456, WallProfileCheck.SketchProblem(double.NaN))));
    }

    [Fact]
    public void No_sketch_message_text()
        => Assert.Equal(Prefix + "Revit kept no readable profile sketch, so the requested shape cannot be confirmed." + Suffix,
            Under(() => WallProfileCheck.FailureMessage(123456, WallProfileCheck.NoSketchProblem())));

    [Fact]
    public void Rectangle_length_message_text_and_missing_curve()
    {
        Assert.Equal(Prefix + "Revit kept no readable profile sketch, and the wall is 8.0000 ft long, but the requested rectangle is 10.0000 ft wide." + Suffix,
            Under(() => WallProfileCheck.FailureMessage(123456, WallProfileCheck.RectangleLengthProblem(10, 8))));

        var missing = Under(() => WallProfileCheck.FailureMessage(123456, WallProfileCheck.RectangleLengthProblem(10, double.NaN)));
        Assert.DoesNotContain("NaN", missing);
    }

    [Fact]
    public void The_message_never_claims_to_know_the_cause()
        => Assert.DoesNotContain("Revit changed",
            WallProfileCheck.FailureMessage(1, WallProfileCheck.DescribeZContainmentMismatch(0, 1, 0, 0.5)!));
}
