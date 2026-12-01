module MyModule {
    class Base {
        function initialize() {
            f1();
            f2();
            Base.f2();
        }

        function f0(b as Base) as Void {
            b.f2();
        }

        function f1() as Void {}

        function f2() as Void {}
        (:debug)
        function f3() as Void {}
        (:release)
        function f3() as Void {}
    }

    function getBase() as Base {
        new Base();
        return new Derived();
    }
}

class Derived extends MyModule.Base {
    function initialize() {
        Base.initialize();
    }

    function use_f2() as Void {
        f2();
        f3();
    }

    function f2() as Void {}
}

class Unrelated {
    function f2() as Void {}
}

function unrelatedF2(x as Unrelated) as Void {
    x.f2();
}

function relatedF2(x as MyModule.Base) as Void {
    x.f2();
}
